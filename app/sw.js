// RallyDeck (RD) app shell. Retain the existing cache scope on upgrade.
// Caches the app shell so the installed app opens instantly; live data (url.json, relay) always goes to the network.
importScripts('push-sw.js?v=628');
importScripts('js/agent-catalog.js?v=628');
const CACHE_PREFIX = 'remote-agent:' + self.registration.scope + ':';
const CACHE = CACHE_PREFIX + 'v628'; // keep in sync with APP_VERSION in js/core.js
const driverAssets = knownAgentCatalog.flatMap(entry => (entry.assets || [])
  .map(asset => entry.versionedIcons ? asset + '?v=' + CACHE.slice(CACHE_PREFIX.length + 1) : asset));
const SHELL = ['push-sw.js?v=628', 'js/shared-rules.js?v=628', 'js/ui-helpers.js?v=628', './', 'index.html', 'html-preview.html', 'glass-tokens.css?v=628', 'glass-fields.css?v=628', 'glass-controls.css?v=628', 'glass-composer.css?v=628', 'css/liquid.css?v=628', 'js/control-surfaces.js?v=628', 'vendor/liquid-glass-engine.mjs?v=628',   'css/tokens.css?v=628', 'css/base.css?v=628', 'css/components.css?v=628', 'css/overview.css?v=628', 'css/chat.css?v=628', 'css/fusion-session.css?v=628', 'css/driver-appearance.css?v=628', 'css/graph.css?v=628', 'css/screen.css?v=628', 'css/overlays.css?v=628', 'css/motion.css?v=628', 'css/phone-control.css?v=628',
  'vendor/preact.mjs?v=628', 'vendor/htm.mjs?v=628', 'js/ui-bridge.js?v=628', 'js/ui-store.js?v=628', 'js/overview-views.js?v=628', 'js/overview-graph.js?v=628', 'vendor/d3-overview.mjs?v=628', 'i18n.js?v=628', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo.png',
  'js/agent-catalog.js?v=628', 'js/core.js?v=628', 'js/fusion.js?v=628', 'js/fusion-session.js?v=628', 'js/gate.js?v=628', 'js/auth.js?v=628', 'js/hub-mobile.js?v=628', 'js/net.js?v=628', 'js/computer-connection.js?v=628', 'js/command-transport.js?v=628', 'js/desktop-operations.js?v=628', 'js/connection-resume.js?v=628', 'js/session-selection.js?v=628', 'js/relay-events.js?v=628', 'js/source-ref.js?v=628', 'js/phone-control.js?v=628', 'js/sheet-core.js?v=628', 'js/sheet-agents.js?v=628', 'js/sheet-menus.js?v=628', 'js/sheet-devices.js?v=628', 'js/sheet-usage.js?v=628', 'js/sheet-main-menu.js?v=628', 'js/notify.js?v=628', 'js/mode.js?v=628', 'js/chat.js?v=628',
  'js/chat-transcript.js?v=628', 'js/history.js?v=628', 'js/files.js?v=628', 'js/screen.js?v=628',   'js/terminal.js?v=628', 'js/composer-operations.js?v=628', 'js/composer.js?v=628', 'js/voice.js?v=628', 'js/local-voice.js?v=628', 'js/voice-worklet.js?v=628',
  'js/transfer.js?v=628', 'js/scanner.js?v=628',
  'js/latency.js?v=628', 'js/image-editor.js?v=628', 'js/ra-core-ui.js?v=628', 'js/overview.js?v=628',
  'markdown-it/markdown-it-15.0.3.min.js', 'js/markdown.js?v=628',
  'vendor/xterm.js?v=6.0.0', 'vendor/xterm.css?v=6.0.0',
  'katex/katex.min.js', 'katex/katex.min.css',
  'katex/fonts/KaTeX_AMS-Regular.woff2', 'katex/fonts/KaTeX_Caligraphic-Bold.woff2',
  'katex/fonts/KaTeX_Caligraphic-Regular.woff2', 'katex/fonts/KaTeX_Fraktur-Bold.woff2',
  'katex/fonts/KaTeX_Fraktur-Regular.woff2', 'katex/fonts/KaTeX_Main-Bold.woff2',
  'katex/fonts/KaTeX_Main-BoldItalic.woff2', 'katex/fonts/KaTeX_Main-Italic.woff2',
  'katex/fonts/KaTeX_Main-Regular.woff2', 'katex/fonts/KaTeX_Math-BoldItalic.woff2',
  'katex/fonts/KaTeX_Math-Italic.woff2', 'katex/fonts/KaTeX_SansSerif-Bold.woff2',
  'katex/fonts/KaTeX_SansSerif-Italic.woff2', 'katex/fonts/KaTeX_SansSerif-Regular.woff2',
  'katex/fonts/KaTeX_Script-Regular.woff2', 'katex/fonts/KaTeX_Size1-Regular.woff2',
  'katex/fonts/KaTeX_Size2-Regular.woff2', 'katex/fonts/KaTeX_Size3-Regular.woff2',
  'katex/fonts/KaTeX_Size4-Regular.woff2', 'katex/fonts/KaTeX_Typewriter-Regular.woff2',
  'logo-fusion.svg', ...driverAssets];
const SHELL_ASSETS = new Set(SHELL.filter(path => path !== './' && path !== 'index.html').map(path => new URL(path, self.registration.scope).href));
const SHELL_ENTRIES = new Set(['./', 'index.html'].map(path => new URL(path, self.registration.scope).pathname));

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const entries = await Promise.all(['./', 'index.html'].map(async path => {
      const request = new Request(path, { cache: 'reload' });
      const response = await fetch(request);
      const html = await response.clone().text();
      const version = html.match(/\bsrc=["'](?:\.\/)?js\/core\.js\?v=(\d+)["']/)?.[1];
      if (!response.ok || CACHE !== CACHE_PREFIX + 'v' + version) throw Error('App shell version mismatch');
      return [request, response];
    }));
    const cache = await caches.open(CACHE);
    await cache.addAll([...SHELL_ASSETS].map(url => new Request(url, { cache: 'reload' })));
    await Promise.all(entries.map(([request, response]) => cache.put(request, response)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith(CACHE_PREFIX + 'v') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
    .then(() => self.clients.matchAll({ type: 'window' }))
    .then(clients => clients.forEach(client => client.postMessage({ appVersion: CACHE.slice(CACHE_PREFIX.length) }))));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const catalog = url.pathname.endsWith('/js/agent-catalog.js');
  const entry = SHELL_ENTRIES.has(url.pathname);
  if (!entry && !SHELL_ASSETS.has(url.href)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cacheKey = entry ? url.origin + url.pathname : e.request;
    if (!entry && !catalog) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    try {
      const response = await fetch(e.request, entry || catalog ? { cache: 'no-cache' } : undefined);
      // The installed worker owns its offline entry HTML alongside its versioned assets.
      if (!entry && response.ok) e.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (error) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      throw error;
    }
  })());
});
