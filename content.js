{
  // Wrapped in a block: after the extension reloads this script is injected into the same page again, and
  // block-scoped variables do not clash with the previous copy.
  let lockedHost = null;
  let told = false;
  let peekMode = 'overlay';
  let peekLongPress = true;
  let expandShortcut = '';
  let labels = {
    openAsTab: 'Open as Tab',
    openInPopup: 'Open in Popup',
    copyUrl: 'Copy Link',
    copied: 'Copied',
    closePeek: 'Close',
  };

  chrome.runtime.sendMessage({ query: true }, (r) => {
    void chrome.runtime.lastError;
    if (!r) return;
    if (!told) lockedHost = r.lockedHost || null; // the reply can arrive after a "just pinned" notice; do not overwrite it with a stale value
    if (r.peekMode) peekMode = r.peekMode;
    if (typeof r.peekLongPress === 'boolean') peekLongPress = r.peekLongPress;
    if (typeof r.key === 'string') expandShortcut = r.key;
    if (r.labels) labels = { ...labels, ...r.labels };
    if (r.peek) peekBar(r.key, r.label);
  });

  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local') return;
    if (c.peekMode) peekMode = c.peekMode.newValue || 'overlay';
    if (c.peekLongPress) peekLongPress = !!c.peekLongPress.newValue;
  });

  chrome.runtime.onMessage.addListener((msg, _, respond) => {
    if ('lockedHost' in msg) {
      told = true;
      lockedHost = msg.lockedHost;
    }
    if (msg.palette) {
      togglePalette();
      respond(true);
    }
    if (msg.peek) peekBar(msg.key, msg.label);
    if (msg.openOverlay) {
      openOverlay(msg.openOverlay);
      respond(true);
    }
    if (msg.expandOverlay && overlay) {
      expandOverlayToTab();
      respond(true);
    }
  });

  // In a popup peek window: Arc's "Open as Tab" bar at the bottom + Esc to dismiss.
  let bar = null;
  function peekBar(key, label) {
    if (bar) return;
    bar = document.createElement('arc-next-peek');
    bar.style.cssText =
      'all:initial!important;position:fixed!important;z-index:2147483647!important;left:50%!important;bottom:16px!important;transform:translateX(-50%)!important;';
    const root = bar.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      button { all: unset; display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 999px;
        font: 500 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #fff; cursor: pointer;
        background: rgb(44 47 56 / .9); backdrop-filter: blur(12px);
        /* inner light ring shows on dark pages, outer dark ring and shadow on light ones */
        box-shadow: inset 0 0 0 1px rgb(255 255 255 / .22), 0 0 0 1px rgb(0 0 0 / .3), 0 8px 24px rgb(0 0 0 / .35); }
      button:hover { background: rgb(56 60 70 / .95); }
      button:focus-visible { outline: 2px solid #8cabe4; outline-offset: 2px; }
      kbd { font: inherit; opacity: .6; margin-left: 2px; }
      svg { width: 14px; height: 14px; }
    </style><button type="button"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 3h4v4M13 3L8 8M7 4H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9"/></svg></button>`;
    root.querySelector('button').append(label);
    if (key) root.querySelector('button').append(Object.assign(document.createElement('kbd'), { textContent: key }));
    root.querySelector('button').addEventListener('click', () => chrome.runtime.sendMessage({ expand: true }));
    document.documentElement.append(bar);
    addEventListener(
      'keydown',
      (e) => {
        if (e.defaultPrevented) return;
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
          e.preventDefault();
          e.stopImmediatePropagation();
          chrome.runtime.sendMessage({ expand: true });
          return;
        }
        if (e.key !== 'Escape') return;
        const el = document.activeElement;
        if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
        chrome.runtime.sendMessage({ closePopupPeek: true });
      },
      true,
    );
  }

  // Arc-style in-page Peek overlay: GPU-composited spring modal with one-click fallback to a native popup window.
  let overlay = null;
  let overlayIframe = null;
  let overlayUrl = '';
  let closingTimer = 0;
  let savedScroll = null;

  function lockHostScroll() {
    if (savedScroll) return;
    const html = document.documentElement;
    const body = document.body;
    savedScroll = {
      htmlOverflow: html.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
      bodyOverflow: body ? body.style.overflow : null,
      bodyOverscroll: body ? body.style.overscrollBehavior : null,
    };
    html.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    if (body) {
      body.style.overflow = 'hidden';
      body.style.overscrollBehavior = 'none';
    }
  }

  function unlockHostScroll() {
    if (!savedScroll) return;
    const html = document.documentElement;
    const body = document.body;
    html.style.overflow = savedScroll.htmlOverflow;
    html.style.overscrollBehavior = savedScroll.htmlOverscroll;
    if (body && savedScroll.bodyOverflow !== null) {
      body.style.overflow = savedScroll.bodyOverflow;
      body.style.overscrollBehavior = savedScroll.bodyOverscroll;
    }
    savedScroll = null;
  }

  function expandOverlayToTab() {
    if (!overlay || !overlayUrl) return;
    const url = overlayUrl;
    closeOverlay(true);
    chrome.runtime.sendMessage({ openTab: url });
  }

  function fallbackOverlayToPopup() {
    if (!overlay || !overlayUrl) return;
    const url = overlayUrl;
    closeOverlay(true);
    chrome.runtime.sendMessage({ open: url });
  }

  function closeOverlay(immediate = false) {
    if (!overlay) return;
    const hostEl = overlay;
    overlay = null;
    overlayIframe = null;
    overlayUrl = '';
    unlockHostScroll();
    chrome.runtime.sendMessage({ peekOverlayEnd: true });
    if (immediate) {
      hostEl.remove();
      return;
    }
    hostEl.dataset.state = 'closing';
    clearTimeout(closingTimer);
    closingTimer = setTimeout(() => hostEl.remove(), 170);
  }

  function openOverlay(url) {
    if (!chrome.runtime?.id) return;
    if (overlay) closeOverlay(true);
    overlayUrl = url;

    const hostEl = document.createElement('arc-next-peek-overlay');
    hostEl.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483646!important;';
    const root = hostEl.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      :host { all: initial; }
      .scrim {
        position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
        background: rgb(10 12 18 / .44); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
        overscroll-behavior: contain;
        opacity: 0; transition: opacity 180ms ease-out;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .shell {
        position: relative; display: flex; align-items: flex-start; gap: 10px;
        transform: translate3d(0, 14px, 0) scale(.965); opacity: 0;
        transition: transform 240ms cubic-bezier(.22, 1, .36, 1), opacity 180ms ease-out;
        will-change: transform, opacity;
      }
      :host([data-state="open"]) .scrim { opacity: 1; }
      :host([data-state="open"]) .shell { transform: translate3d(0, 0, 0) scale(1); opacity: 1; }
      :host([data-state="closing"]) .scrim { opacity: 0; transition: opacity 150ms ease-in; }
      :host([data-state="closing"]) .shell { transform: translate3d(0, 10px, 0) scale(.97); opacity: 0; transition: transform 150ms ease-in, opacity 140ms ease-in; }
      .card {
        position: relative; width: min(84vw, 1180px); height: 86vh; border-radius: 14px; overflow: hidden;
        background: #fff;
        box-shadow: 0 0 0 1px rgb(255 255 255 / .18), 0 24px 68px rgb(0 0 0 / .42);
      }
      @media (prefers-color-scheme: dark) { .card { background: #181a20; } }
      iframe {
        display: block; width: 100%; height: 100%; border: 0; background: transparent;
        overscroll-behavior: contain;
        opacity: 0; transition: opacity 160ms ease-out;
      }
      .card.loaded iframe { opacity: 1; }
      .spinner {
        position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        pointer-events: none; transition: opacity 140ms ease-out;
      }
      .card.loaded .spinner { opacity: 0; }
      .ring {
        width: 26px; height: 26px; border-radius: 50%;
        border: 2.5px solid rgb(128 134 148 / .25); border-top-color: rgb(128 134 148 / .85);
        animation: spin .75s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      .rail {
        display: flex; flex-direction: column; gap: 8px; padding-top: 2px;
      }
      .btn {
        all: unset; position: relative; width: 34px; height: 34px; border-radius: 999px; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        color: #fff; background: rgb(32 35 44 / .82); backdrop-filter: blur(12px);
        box-shadow: inset 0 0 0 1px rgb(255 255 255 / .18), 0 4px 14px rgb(0 0 0 / .28);
        transition: transform 140ms cubic-bezier(.22, 1, .36, 1), background 140ms ease;
      }
      .btn:hover { background: rgb(52 56 68 / .94); transform: scale(1.06); }
      .btn:active { transform: scale(.96); }
      .btn:focus-visible { outline: 2px solid #8cabe4; outline-offset: 2px; }
      .btn svg { width: 15px; height: 15px; pointer-events: none; }
      .tip {
        position: absolute; right: calc(100% + 10px); top: 50%;
        transform: translate3d(4px, -50%, 0); opacity: 0; pointer-events: none;
        display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
        padding: 6px 10px; border-radius: 8px;
        font: 500 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #fff;
        background: rgb(24 27 34 / .94); backdrop-filter: blur(12px);
        box-shadow: inset 0 0 0 1px rgb(255 255 255 / .16), 0 6px 20px rgb(0 0 0 / .35);
        transition: opacity 120ms ease, transform 140ms cubic-bezier(.22, 1, .36, 1);
      }
      .tip kbd {
        font: 500 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
        padding: 2px 5px; border-radius: 4px; color: rgb(255 255 255 / .82);
        background: rgb(255 255 255 / .14);
      }
      .btn:hover .tip, .btn:focus-visible .tip { opacity: 1; transform: translate3d(0, -50%, 0); }
      @media (max-width: 760px) {
        .shell { flex-direction: column-reverse; align-items: flex-end; gap: 8px; }
        .rail { flex-direction: row; padding-top: 0; }
        .card { width: 92vw; height: 82vh; }
        .tip { right: 0; top: calc(100% + 8px); transform: translate3d(0, -4px, 0); }
        .btn:hover .tip, .btn:focus-visible .tip { transform: translate3d(0, 0, 0); }
      }
    </style>
    <div class="scrim">
      <div class="shell">
        <div class="card">
          <div class="spinner"><div class="ring"></div></div>
          <iframe referrerpolicy="strict-origin-when-cross-origin"></iframe>
        </div>
        <div class="rail">
          <button type="button" class="btn" data-act="close"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
          <button type="button" class="btn" data-act="tab"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 3h4v4M13 3L8 8M7 4H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V9"/></svg></button>
          <button type="button" class="btn" data-act="popup"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="3.5" width="11" height="9" rx="1.8"/><path d="M2.5 6.5h11"/></svg></button>
          <button type="button" class="btn" data-act="copy"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6.5 9.5l3-3M5.3 10.7a2.5 2.5 0 0 1 0-3.5l1.4-1.4a2.5 2.5 0 0 1 3.5 0M10.7 5.3a2.5 2.5 0 0 1 0 3.5l-1.4 1.4a2.5 2.5 0 0 1-3.5 0"/></svg></button>
        </div>
      </div>
    </div>`;

    const scrim = root.querySelector('.scrim');
    const card = root.querySelector('.card');
    const iframe = root.querySelector('iframe');
    const [bClose, bTab, bPopup, bCopy] = root.querySelectorAll('.btn');
    const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
    const tabKey = expandShortcut || (isMac ? '⌘O' : 'Ctrl+O');
    const attachTip = (btn, text, key) => {
      const tip = document.createElement('span');
      tip.className = 'tip';
      tip.append(document.createElement('span'));
      tip.firstChild.textContent = text;
      if (key) {
        const kbd = document.createElement('kbd');
        kbd.textContent = key;
        tip.append(kbd);
      }
      btn.setAttribute('aria-label', key ? `${text} (${key})` : text);
      btn.append(tip);
      return tip.firstChild;
    };
    attachTip(bClose, labels.closePeek, 'Esc');
    attachTip(bTab, labels.openAsTab, tabKey);
    attachTip(bPopup, labels.openInPopup);
    const copyTipText = attachTip(bCopy, labels.copyUrl);

    scrim.addEventListener('click', (e) => {
      if (e.target === scrim) closeOverlay();
    });
    let swipeX = 0;
    let swipeReset = 0;
    scrim.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.target !== scrim || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
        swipeX += e.deltaX;
        clearTimeout(swipeReset);
        swipeReset = setTimeout(() => {
          swipeX = 0;
        }, 160);
        if (Math.abs(swipeX) > 120) {
          swipeX = 0;
          closeOverlay();
        }
      },
      { passive: false },
    );

    bClose.addEventListener('click', () => closeOverlay());
    bTab.addEventListener('click', () => expandOverlayToTab());
    bPopup.addEventListener('click', () => fallbackOverlayToPopup());
    const copySvg = bCopy.querySelector('svg');
    const linkPath = copySvg.innerHTML;
    bCopy.addEventListener('click', () => {
      navigator.clipboard?.writeText(overlayUrl).catch(() => {});
      copyTipText.textContent = labels.copied;
      copySvg.innerHTML = '<path d="M3.5 8.5l3 3 6-6.5" stroke-width="2"/>';
      setTimeout(() => {
        copyTipText.textContent = labels.copyUrl;
        copySvg.innerHTML = linkPath;
      }, 1200);
    });

    iframe.addEventListener('load', () => card.classList.add('loaded'));
    lockHostScroll();
    document.documentElement.append(hostEl);
    overlay = hostEl;
    overlayIframe = iframe;

    requestAnimationFrame(() => {
      if (overlay === hostEl) hostEl.dataset.state = 'open';
    });

    // Enable per-tab DNR header stripping before loading the target URL so blocked sites render on first try.
    chrome.runtime.sendMessage({ peekOverlayStart: true }, () => {
      void chrome.runtime.lastError;
      if (overlay === hostEl) iframe.src = url;
    });
  }

  function triggerPeek(url) {
    if (peekMode === 'popup') chrome.runtime.sendMessage({ open: url });
    else openOverlay(url);
  }

  // ⌘T overlay: a transparent full-viewport iframe holding the extension's own page, isolated from the page's
  // styles and scripts.
  let frame = null;
  function togglePalette() {
    if (frame) {
      frame.remove();
      frame = null;
      return;
    }
    frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('palette.html');
    frame.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;' +
      'height:100vh!important;border:0!important;z-index:2147483647!important;color-scheme:light dark!important;';
    document.documentElement.append(frame);
    frame.focus();
  }

  addEventListener('message', (e) => {
    if (frame && e.source === frame.contentWindow && e.data === 'arc-next-close') togglePalette();
    if (overlay && overlayIframe && e.source === overlayIframe.contentWindow && e.data?.arcNextPeek) {
      if (e.data.arcNextPeek === 'close') closeOverlay();
      else if (e.data.arcNextPeek === 'expand') expandOverlayToTab();
      else if (e.data.arcNextPeek === 'nav' && typeof e.data.url === 'string' && /^https?:/.test(e.data.url)) overlayUrl = e.data.url;
    }
  });

  addEventListener(
    'keydown',
    (e) => {
      if (!overlay) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeOverlay();
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        e.stopImmediatePropagation();
        expandOverlayToTab();
      }
    },
    true,
  );

  function webLinkFrom(event) {
    const a = event.composedPath().find((n) => n.tagName === 'A' && n.href);
    if (!a || a.hasAttribute('download')) return null;
    try {
      const url = new URL(a.href);
      return /^https?:$/.test(url.protocol) ? { a, url } : null;
    } catch {
      return null;
    }
  }

  // Long-press any link (~420ms) to open Peek without needing a keyboard modifier.
  let holdTimer = 0;
  let holdStart = null;
  let suppressClickUntil = 0;

  const cancelHold = () => {
    if (!holdTimer) return;
    clearTimeout(holdTimer);
    holdTimer = 0;
    holdStart = null;
  };

  addEventListener(
    'pointerdown',
    (e) => {
      if (!chrome.runtime?.id || !peekLongPress || e.button !== 0 || e.pointerType === 'touch' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const hit = webLinkFrom(e);
      if (!hit) return;
      cancelHold();
      holdStart = { x: e.clientX, y: e.clientY };
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        holdStart = null;
        suppressClickUntil = Date.now() + 500;
        triggerPeek(hit.url.href);
      }, 420);
    },
    true,
  );

  addEventListener(
    'pointermove',
    (e) => {
      if (!holdStart) return;
      if (Math.hypot(e.clientX - holdStart.x, e.clientY - holdStart.y) > 10) cancelHold();
    },
    true,
  );
  addEventListener('pointerup', cancelHold, true);
  addEventListener('pointercancel', cancelHold, true);
  addEventListener('dragstart', cancelHold, true);

  addEventListener(
    'click',
    (e) => {
      if (!chrome.runtime?.id) return;
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey) return;
      const hit = webLinkFrom(e);
      if (!hit) return;

      // Shift + Click peeks any web link on any page.
      if (e.shiftKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        triggerPeek(hit.url.href);
        return;
      }

      // In pinned tabs, a plain click on an external link opens in Peek.
      if (!lockedHost || hit.a.target === '_blank') return;
      // Leave links to the pinned host alone, and links to the current page's own host (e.g. after a redirect to a sign-in page).
      if (hit.url.hostname === lockedHost || hit.url.hostname === location.hostname) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      triggerPeek(hit.url.href);
    },
    true,
  );
}
