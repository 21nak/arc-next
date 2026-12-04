// Toolbar popup: the extension's few settings, plus links to the pages that hold the rest.
import { LANGS, ready, t } from './i18n.js';

const HOURS = [0, 12, 24, 72, 168];
const $ = (id) => document.getElementById(id);
const opt = (value, label, on) => Object.assign(document.createElement('option'), { value, textContent: label, selected: on });

async function render() {
  await ready;
  const {
    lang = 'auto',
    archiveHours = 12,
    peekMode = 'overlay',
    peekLongPress = true,
    autoTabGroups = true,
    dissolveLonelyGroup = true,
  } = await chrome.storage.local.get(['lang', 'archiveHours', 'peekMode', 'peekLongPress', 'autoTabGroups', 'dissolveLonelyGroup']);
  document.documentElement.lang = lang === 'auto' ? chrome.i18n.getUILanguage() : lang;
  $('l-lang').textContent = t('language');
  $('l-cleanup').textContent = t('cleanup');
  $('l-peek-mode').textContent = t('peekMode');
  $('l-peek-hold').textContent = t('peekLongPress');
  $('l-auto-groups').textContent = t('autoTabGroups');
  $('l-lonely-group').textContent = t('dissolveLonelyGroup');
  // Language names stay in their own language so anyone can find theirs.
  $('lang').replaceChildren(opt('auto', t('followChrome'), lang === 'auto'), ...Object.entries(LANGS).map(([v, name]) => opt(v, name, v === lang)));
  $('peek-mode').replaceChildren(opt('overlay', t('peekOverlay'), peekMode === 'overlay'), opt('popup', t('peekPopup'), peekMode === 'popup'));
  $('peek-hold').checked = peekLongPress;
  $('auto-groups').checked = autoTabGroups;
  $('lonely-group').checked = dissolveLonelyGroup;
  $('hours').value = Math.max(0, HOURS.indexOf(archiveHours));
  $('when').textContent = archiveHours ? t('dur', archiveHours) : t('never');
  $('hours').setAttribute('aria-valuetext', $('when').textContent);
  document.querySelector('.ticks').firstElementChild.textContent = t('off');
  $('shortcuts').textContent = t('shortcuts');
  $('import').textContent = t('importArc');
  $('guide').textContent = t('guide');
}

$('lang').onchange = (e) => chrome.storage.local.set({ lang: e.target.value });
$('peek-mode').onchange = (e) => chrome.storage.local.set({ peekMode: e.target.value });
$('peek-hold').onchange = (e) => chrome.storage.local.set({ peekLongPress: e.target.checked });
$('auto-groups').onchange = (e) => chrome.storage.local.set({ autoTabGroups: e.target.checked });
$('lonely-group').onchange = (e) => chrome.storage.local.set({ dissolveLonelyGroup: e.target.checked });
// Registered after i18n.js's own listener, so the language has already switched when this runs.
chrome.storage.onChanged.addListener(
  (c) => (c.lang || c.archiveHours || c.peekMode || c.peekLongPress || c.autoTabGroups || c.dissolveLonelyGroup) && render(),
);
$('hours').oninput = (e) => chrome.storage.local.set({ archiveHours: HOURS[e.target.value] });
const go = (url) => () => chrome.tabs.create({ url }).then(() => close());
$('shortcuts').onclick = go('chrome://extensions/shortcuts');
$('import').onclick = go('onboarding.html#import');
$('guide').onclick = go('onboarding.html');

render();
