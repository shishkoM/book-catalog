/* The no-work background path reads only the refresh setting. */
(() => {
  'use strict';
  if (!window.Otzaria) return;
  let boot = null, ready = false, started = false;
  const unwrap = value => value?.data ?? value?.result ?? value;
  async function readEnabledSettings() {
    const raw = await window.Otzaria.call('storage.get', { key: 'refresh_settings_v1' });
    const data = unwrap(raw), settings = data?.value ?? data ?? {};
    return raw?.success !== false && settings.auto === true ? settings : null;
  }
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src; script.onload = resolve;
      script.onerror = () => reject(new Error(`Could not load ${src}`));
      document.body.appendChild(script);
    });
  }
  async function start() {
    if (!boot || !ready || started) return;
    started = true;
    const startedAt = Date.now();
    let delegated = false, closed = false, pending;
    const close = event => {
      if (event.persisted) return;
      closed = true;
      pending?.cancel();
    };
    window.addEventListener('pagehide', close);
    try {
      if (!await readEnabledSettings() || closed) return;
      await loadScript('catalog-runtime.js');
      if (closed) return;
      // Reuse the small settings reads as a check of host response time.
      // The last read also picks up any changes made since activation.
      let settings;
      pending = BookCatalogRuntime.createStartupWait({ probe: async () => {
        if (BookCatalogRuntime.foregroundReadSince(startedAt)) return false;
        settings = await readEnabledSettings();
        return Boolean(settings);
      } });
      if (await pending.ready !== 'responsive' || closed || BookCatalogRuntime.foregroundReadSince(startedAt)) return;
      window.__bookCatalogBackgroundBoot = { boot, ready: true, settings, startedAt, waited: true };
      for (const resource of ['catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']) {
        if (closed) return;
        await loadScript(resource);
      }
      delegated = true;
    } catch (error) { console.warn('[book-catalog] background bootstrap failed', error); }
    finally {
      window.removeEventListener('pagehide', close);
      if (!delegated) {
        try { await window.Otzaria.call('plugin.backgroundDone'); }
        catch (error) { console.warn('[book-catalog] background completion failed', error); }
      }
    }
  }
  window.Otzaria.on('plugin.boot', payload => { boot = payload; void start(); });
  window.Otzaria.on('plugin.ready', () => { ready = true; void start(); });
})();
