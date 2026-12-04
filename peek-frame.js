// Runs inside subframes to forward Esc, expand shortcut, and navigation URLs to the host Peek overlay.
if (window.top !== window.self) {
  const send = (type, extra) => {
    try {
      window.top.postMessage({ arcNextPeek: type, ...extra }, '*');
    } catch {}
  };

  send('nav', { url: location.href });
  addEventListener('hashchange', () => send('nav', { url: location.href }));
  addEventListener('popstate', () => send('nav', { url: location.href }));

  addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        e.stopImmediatePropagation();
        send('expand');
        return;
      }
      if (e.key === 'Escape') {
        const el = document.activeElement;
        const editing = el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
        if (!editing) {
          e.preventDefault();
          send('close');
        }
      }
    },
    true,
  );
}
