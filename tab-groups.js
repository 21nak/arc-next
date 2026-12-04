// Tabius-style automatic tab grouping policies integrated into arc-next (personal branch):
// 1. Page-spawned links (Cmd+click / target=_blank) group with their opener tab (excluding pinned tabs & 🧲 Space groups).
// 2. External-app links (Slack / mail / WeChat / Cmd+T) route by hostname into matching non-Space groups, pair with a
//    matching ungrouped orphan tab, or stay ungrouped outside active groups.
// 3. Non-Space tab groups with only 1 remaining tab dissolve automatically.

import { MARK } from './lib.js';

const TAB_GROUP_NONE = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
const FROM_PAGE_WAIT_MS = 220;
const NEWBORN_TTL_MS = 5000;
const EJECT_DELAYS_MS = [40, 120, 250, 500, 1000, 2000];
const STARTUP_GRACE_MS = 2000;
const LONELY_DEBOUNCE_MS = 150;

const fromPage = new Set();
const newbornUntil = new Map();
const fromPageWaiters = new Map();
const lonelyPending = new Map();
let startupGraceUntil = 0;

const isDragError = (err) => String(err).includes('Tabs cannot be edited right now');

function getWebHostname(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function isManagedSpaceGroup(groupId) {
  if (groupId == null || groupId === TAB_GROUP_NONE) return false;
  const g = await chrome.tabGroups.get(groupId).catch(() => null);
  return !!g?.title?.startsWith(MARK);
}

async function getPrefs() {
  return chrome.storage.local.get({ autoTabGroups: true, dissolveLonelyGroup: true });
}

function pruneNewborn() {
  const now = Date.now();
  for (const [id, until] of newbornUntil) {
    if (until < now) newbornUntil.delete(id);
  }
}

function isNewborn(tabId) {
  const until = newbornUntil.get(tabId);
  return until != null && until > Date.now();
}

function markFromPage(tabId) {
  fromPage.add(tabId);
  const waiters = fromPageWaiters.get(tabId);
  if (waiters) {
    fromPageWaiters.delete(tabId);
    for (const resolve of waiters) resolve(true);
  }
}

function forget(tabId) {
  fromPage.delete(tabId);
  newbornUntil.delete(tabId);
  const waiters = fromPageWaiters.get(tabId);
  if (waiters) {
    fromPageWaiters.delete(tabId);
    for (const resolve of waiters) resolve(false);
  }
}

function waitForOpenedFromPage(tabId, timeoutMs = FROM_PAGE_WAIT_MS) {
  if (fromPage.has(tabId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      const list = fromPageWaiters.get(tabId);
      if (list) {
        const next = list.filter((fn) => fn !== finish);
        if (next.length) fromPageWaiters.set(tabId, next);
        else fromPageWaiters.delete(tabId);
      }
      resolve(value);
    };
    const list = fromPageWaiters.get(tabId) ?? [];
    list.push(finish);
    fromPageWaiters.set(tabId, list);
    setTimeout(() => finish(fromPage.has(tabId)), timeoutMs);
  });
}

async function groupFromPage(newTab) {
  if (newTab.id == null) return;
  const { autoTabGroups } = await getPrefs();
  if (!autoTabGroups) return;

  const tab = await chrome.tabs.get(newTab.id).catch(() => null);
  if (!tab?.openerTabId || tab.pinned) return;

  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (!opener || opener.pinned || opener.windowId !== tab.windowId) return;
  // Respect arc-next 🧲 Space groups: tabs spawned from a Space stay outside it.
  if (await isManagedSpaceGroup(opener.groupId)) return;

  const newHost = getWebHostname(tab.pendingUrl || tab.url);
  const openerHost = getWebHostname(opener.pendingUrl || opener.url);
  if (!newHost || !openerHost) return;

  const wasActive = tab.active;
  const options =
    opener.groupId !== TAB_GROUP_NONE
      ? { groupId: opener.groupId, tabIds: [tab.id] }
      : { tabIds: [opener.id, tab.id], createProperties: { windowId: tab.windowId } };

  try {
    const groupId = await chrome.tabs.group(options);
    if (wasActive) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    const group = await chrome.tabGroups.get(groupId).catch(() => null);
    if (group && !group.title) {
      await chrome.tabGroups.update(groupId, { title: openerHost }).catch(() => {});
    }
  } catch (err) {
    if (isDragError(err)) setTimeout(() => void groupFromPage(tab), 60);
  }
}

async function findMatchingDomainGroup(tab) {
  const hostname = getWebHostname(tab.pendingUrl || tab.url);
  if (!hostname || tab.id == null || tab.windowId == null) return null;

  const [tabs, groups] = await Promise.all([chrome.tabs.query({ windowId: tab.windowId }), chrome.tabGroups.query({ windowId: tab.windowId })]);
  const spaceGroupIds = new Set(groups.filter((g) => g.title?.startsWith(MARK)).map((g) => g.id));

  const candidates = new Map();
  for (const candidate of tabs) {
    if (candidate.id === tab.id || candidate.pinned || candidate.groupId == null || candidate.groupId === TAB_GROUP_NONE) continue;
    if (spaceGroupIds.has(candidate.groupId)) continue;
    const score = candidates.get(candidate.groupId) ?? { matchingTabs: 0, distance: Number.POSITIVE_INFINITY };
    if (getWebHostname(candidate.pendingUrl || candidate.url) === hostname) {
      score.matchingTabs += 1;
      score.distance = Math.min(score.distance, Math.abs(candidate.index - tab.index));
    }
    candidates.set(candidate.groupId, score);
  }

  const best = [...candidates.entries()]
    .filter(([, s]) => s.matchingTabs > 0)
    .sort((a, b) => b[1].matchingTabs - a[1].matchingTabs || a[1].distance - b[1].distance || a[0] - b[0])[0];
  return best ? best[0] : null;
}

async function joinMatchingDomainGroup(tab) {
  if (tab.id == null || tab.pinned) return false;
  const groupId = await findMatchingDomainGroup(tab);
  if (groupId == null) return false;
  if (tab.groupId === groupId) return true;
  const wasActive = tab.active;
  try {
    await chrome.tabs.group({ groupId, tabIds: tab.id });
    if (wasActive) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    return true;
  } catch (err) {
    if (isDragError(err)) setTimeout(() => void ejectIfExternal(tab.id), 80);
    return false;
  }
}

async function createGroupForMatchingOrphan(tab) {
  if (tab.pinned) return false;
  const hostname = getWebHostname(tab.pendingUrl || tab.url);
  if (!hostname || tab.id == null || tab.windowId == null) return false;

  const tabs = await chrome.tabs.query({ windowId: tab.windowId });
  const orphan = tabs
    .filter((c) => c.id != null && c.id !== tab.id && !c.pinned && c.groupId === TAB_GROUP_NONE && getWebHostname(c.pendingUrl || c.url) === hostname)
    .sort((a, b) => Math.abs(a.index - tab.index) - Math.abs(b.index - tab.index))[0];
  if (orphan?.id == null) return false;

  const wasActive = tab.active;
  try {
    const groupId = await chrome.tabs.group({
      tabIds: [orphan.id, tab.id],
      createProperties: { windowId: tab.windowId },
    });
    await chrome.tabGroups.update(groupId, { title: hostname }).catch(() => {});
    if (wasActive) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    return true;
  } catch (err) {
    if (isDragError(err)) setTimeout(() => void ejectIfExternal(tab.id), 80);
    return false;
  }
}

async function ejectIfExternal(tabId) {
  if (Date.now() < startupGraceUntil) return;
  if (fromPage.has(tabId) || !isNewborn(tabId)) return;
  const { autoTabGroups } = await getPrefs();
  if (!autoTabGroups) return;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.pinned) {
    if (!tab) forget(tabId);
    return;
  }
  if (fromPage.has(tabId)) return;

  if (await joinMatchingDomainGroup(tab)) return;
  if (await createGroupForMatchingOrphan(tab)) return;
  if (tab.groupId == null || tab.groupId === TAB_GROUP_NONE) return;

  try {
    await chrome.tabs.ungroup(tabId);
  } catch (err) {
    if (isDragError(err)) {
      setTimeout(() => void ejectIfExternal(tabId), 80);
      return;
    }
  }

  const after = await chrome.tabs.get(tabId).catch(() => null);
  if (!after || after.groupId == null || after.groupId === TAB_GROUP_NONE) return;
  // Groups are contiguous: move out to the end of the window before ungrouping.
  await chrome.tabs.move(tabId, { index: -1 }).catch(() => {});
  await chrome.tabs.ungroup(tabId).catch(() => {});
}

function watchNewborn(tabId) {
  pruneNewborn();
  newbornUntil.set(tabId, Date.now() + NEWBORN_TTL_MS);
  for (const delay of EJECT_DELAYS_MS) {
    setTimeout(() => void ejectIfExternal(tabId), delay);
  }
  setTimeout(() => {
    newbornUntil.delete(tabId);
    fromPage.delete(tabId);
  }, NEWBORN_TTL_MS + 500);
}

function scheduleLonelyCheck(groupId) {
  if (groupId == null || groupId === TAB_GROUP_NONE) return;
  const existing = lonelyPending.get(groupId);
  if (existing) clearTimeout(existing);
  lonelyPending.set(
    groupId,
    setTimeout(() => {
      lonelyPending.delete(groupId);
      void dissolveIfLonely(groupId);
    }, LONELY_DEBOUNCE_MS),
  );
}

async function dissolveIfLonely(groupId) {
  const { dissolveLonelyGroup } = await getPrefs();
  if (!dissolveLonelyGroup) return;
  if (groupId == null || groupId === TAB_GROUP_NONE) return;
  // Never dissolve arc-next 🧲 Space groups.
  if (await isManagedSpaceGroup(groupId)) return;

  const tabs = await chrome.tabs.query({ groupId }).catch(() => null);
  if (tabs?.length !== 1 || tabs[0].id == null || tabs[0].pinned) return;
  try {
    await chrome.tabs.ungroup(tabs[0].id);
  } catch (err) {
    if (isDragError(err)) scheduleLonelyCheck(groupId);
  }
}

async function scanWindowForLonelyGroups(windowId) {
  if (windowId == null || windowId < 0) return;
  const { dissolveLonelyGroup } = await getPrefs();
  if (!dissolveLonelyGroup) return;
  const groups = await chrome.tabGroups.query({ windowId }).catch(() => []);
  for (const g of groups) {
    if (!g.title?.startsWith(MARK)) scheduleLonelyCheck(g.id);
  }
}

export function registerTabGroupPolicies() {
  chrome.runtime.onStartup.addListener(() => {
    startupGraceUntil = Date.now() + STARTUP_GRACE_MS;
  });

  chrome.webNavigation?.onCreatedNavigationTarget?.addListener((details) => {
    if (details.tabId >= 0) markFromPage(details.tabId);
  });

  chrome.tabs.onCreated.addListener((tab) => {
    if (tab.id == null || tab.pinned) return;
    watchNewborn(tab.id);
    void waitForOpenedFromPage(tab.id).then((openedFromPage) => {
      if (openedFromPage) void groupFromPage(tab);
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.groupId != null) {
      void scanWindowForLonelyGroups(tab.windowId);
      if (info.groupId !== TAB_GROUP_NONE) scheduleLonelyCheck(info.groupId);
    }
    if (info.groupId != null || info.url != null || info.status === 'complete') {
      void ejectIfExternal(tabId);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    forget(tabId);
    if (!removeInfo.isWindowClosing) void scanWindowForLonelyGroups(removeInfo.windowId);
  });

  chrome.tabGroups.onRemoved.addListener((group) => {
    const timer = lonelyPending.get(group.id);
    if (timer) {
      clearTimeout(timer);
      lonelyPending.delete(group.id);
    }
  });
}
