/* The no-work background path reads only the refresh setting. */
(() => {
  'use strict';
  if (!window.Otzaria) return;
  let boot = null, ready = false, started = false;
  const unwrap = value => value?.data ?? value?.result ?? value;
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
    let delegated = false;
    try {
      const raw = await window.Otzaria.call('storage.get', { key: 'refresh_settings_v1' });
      const data = unwrap(raw), settings = data?.value ?? data ?? {};
      // A missing provider or an empty cache is not an automatic-refresh opt-in.
      // The visible page can populate a new catalogue without a second copy.
      if (raw?.success === false || settings.auto !== true) return;
      window.__bookCatalogBackgroundBoot = { boot, ready: true, settings };
      for (const resource of ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']) await loadScript(resource);
      delegated = true;
    } catch (error) { console.warn('[book-catalog] background bootstrap failed', error); }
    finally {
      if (!delegated) {
        try { await window.Otzaria.call('plugin.backgroundDone'); }
        catch (error) { console.warn('[book-catalog] background completion failed', error); }
      }
    }
  }
  window.Otzaria.on('plugin.boot', payload => { boot = payload; void start(); });
  window.Otzaria.on('plugin.ready', () => { ready = true; void start(); });
})();
