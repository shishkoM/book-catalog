/* The no-work background path reads settings + a small summary, not the UI. */
(() => {
  'use strict';
  if (!window.Otzaria) return;
  let boot = null, ready = false, started = false;
  const unwrap = value => value?.data ?? value?.result ?? value;
  function readSummary() {
    return new Promise(resolve => {
      if (!window.indexedDB) { resolve(null); return; }
      const request = indexedDB.open('book_catalog_cache_v1', 2);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('catalogs')) request.result.createObjectStore('catalogs', { keyPath: 'key' });
        if (!request.result.objectStoreNames.contains('standalone')) request.result.createObjectStore('standalone', { keyPath: 'key' });
      };
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('catalogs', 'readonly');
        const read = tx.objectStore('catalogs').get('catalogSummary');
        let summary = null;
        read.onsuccess = () => { summary = read.result || null; };
        tx.oncomplete = () => { db.close(); resolve(summary); };
        tx.onabort = tx.onerror = () => { db.close(); resolve(null); };
      };
    });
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
    let delegated = false;
    try {
      const [raw, rawOtzarCompletion, summary] = await Promise.all([
        window.Otzaria.call('storage.get', { key: 'refresh_settings_v1' }),
        // Existing rows can belong to an incomplete Otzar fetch. An unavailable
        // marker must delegate source discovery rather than assume completion.
        window.Otzaria.call('storage.get', { key: 'otzar_catalogue_complete_v1' }).catch(() => null),
        readSummary()
      ]);
      const data = unwrap(raw), settings = data?.value ?? data ?? {};
      const completionData = unwrap(rawOtzarCompletion);
      const completion = completionData?.value ?? completionData;
      const otzarComplete = completion === true || completion?.complete === true;
      const providers = new Set(summary?.providers || []);
      const missing = ['otzar', 'responsa', 'hebrewbooks'].some(provider => settings.sources?.[provider] !== false &&
        (!providers.has(provider) || (summary?.sourceCompleteness ? summary.sourceCompleteness[provider] !== true : provider === 'otzar' && !otzarComplete)));
      if (settings.auto !== true && summary?.version === 1 && summary.complete && !missing) return;
      // Load the common data code only when a refresh or source discovery is
      // required. It has a headless init path; no UI, styles or Excel are loaded.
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
