// Caches the app shell so the installed app opens instantly; live data (url.json, relay) always goes to the network.
importScripts('push-sw.js?v=592');
const CACHE_PREFIX = 'remote-agent:' + self.registration.scope + ':';
const CACHE = CACHE_PREFIX + 'v592'; // keep in sync with APP_VERSION in js/core.js
const SHELL = ['push-sw.js?v=592', 'js/shared-rules.js?v=592', 'js/ui-helpers.js?v=592', './', 'index.html', 'glass-tokens.css?v=592', 'glass-fields.css?v=592', 'glass-controls.css?v=592', 'glass-composer.css?v=592', 'js/control-surfaces.js?v=592',   'css/tokens.css?v=592', 'css/base.css?v=592', 'css/components.css?v=592', 'css/overview.css?v=592', 'css/chat.css?v=592', 'css/graph.css?v=592', 'css/screen.css?v=592', 'css/overlays.css?v=592', 'css/motion.css?v=592', 'css/phone-control.css?v=592',
  'vendor/preact.mjs?v=592', 'vendor/htm.mjs?v=592', 'js/ui-bridge.js?v=592', 'js/ui-store.js?v=592', 'js/overview-views.js?v=592', 'js/overview-graph.js?v=592', 'vendor/d3-overview.mjs?v=592', 'i18n.js?v=592', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo.png',
  'js/core.js?v=592', 'js/fusion.js?v=592', 'js/gate.js?v=592', 'js/auth.js?v=592', 'js/hub-mobile.js?v=592', 'js/net.js?v=592', 'js/computer-connection.js?v=592', 'js/command-transport.js?v=592', 'js/desktop-operations.js?v=592', 'js/connection-resume.js?v=592', 'js/session-selection.js?v=592', 'js/relay-events.js?v=592', 'js/source-ref.js?v=592', 'js/peers.js?v=592', 'js/phone-control.js?v=592', 'js/sheet-core.js?v=592', 'js/sheet-agents.js?v=592', 'js/sheet-menus.js?v=592', 'js/sheet-devices.js?v=592', 'js/sheet-usage.js?v=592', 'js/sheet-main-menu.js?v=592', 'js/notify.js?v=592', 'js/mode.js?v=592', 'js/chat.js?v=592',
  'js/chat-transcript.js?v=592', 'js/history.js?v=592', 'js/files.js?v=592', 'js/screen.js?v=592',   'js/terminal.js?v=592', 'js/composer-operations.js?v=592', 'js/composer.js?v=592', 'js/voice.js?v=592', 'js/local-voice.js?v=592', 'js/voice-worklet.js?v=592',
  'js/transfer.js?v=592', 'js/scanner.js?v=592',
  'js/latency.js?v=592', 'js/image-editor.js?v=592', 'js/ra-core-ui.js?v=592', 'js/overview.js?v=592',
  'markdown-it/markdown-it-15.0.3.min.js', 'js/markdown.js?v=592',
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
  'logo-fusion.svg', 'logo-opencode.svg', 'logo-opencode-dark.svg', 'logo-opencode-light.svg', 'logo-cursor-dark.svg', 'logo-cursor-light.svg',
  'logo-devin-dark.svg', 'logo-devin-light.svg',
  'logo-agy.svg?v=592', 'logo-claude-dark.svg', 'logo-claude-light.svg',
  'logo-codex-dark.svg', 'logo-codex-light.svg'];
const SHELL_ASSETS = new Set(SHELL.filter(path => path !== './' && path !== 'index.html').map(path => new URL(path, self.registration.scope).href));
const SHELL_ENTRIES = new Set(['./', 'index.html'].map(path => new URL(path, self.registration.scope).pathname));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(path => new Request(path, { cache: 'reload' })))).then(() => self.skipWaiting()));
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
  const entry = SHELL_ENTRIES.has(url.pathname);
  if (!entry && !SHELL_ASSETS.has(url.href)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cacheKey = entry ? url.origin + url.pathname : e.request;
    if (!entry) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }
    try {
      const response = await fetch(e.request, entry ? { cache: 'no-cache' } : undefined);
      if (response.ok) e.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (error) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      throw error;
    }
  })());
});
