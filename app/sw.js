// Caches the app shell so the installed app opens instantly; live data (url.json, relay) always goes to the network.
importScripts('push-sw.js?v=599');
const CACHE_PREFIX = 'remote-agent:' + self.registration.scope + ':';
const CACHE = CACHE_PREFIX + 'v599'; // keep in sync with APP_VERSION in js/core.js
const SHELL = ['push-sw.js?v=599', 'js/shared-rules.js?v=599', 'js/ui-helpers.js?v=599', './', 'index.html', 'glass-tokens.css?v=599', 'glass-fields.css?v=599', 'glass-controls.css?v=599', 'glass-composer.css?v=599', 'js/control-surfaces.js?v=599',   'css/tokens.css?v=599', 'css/base.css?v=599', 'css/components.css?v=599', 'css/overview.css?v=599', 'css/chat.css?v=599', 'css/graph.css?v=599', 'css/screen.css?v=599', 'css/overlays.css?v=599', 'css/motion.css?v=599', 'css/phone-control.css?v=599',
  'vendor/preact.mjs?v=599', 'vendor/htm.mjs?v=599', 'js/ui-bridge.js?v=599', 'js/ui-store.js?v=599', 'js/overview-views.js?v=599', 'js/overview-graph.js?v=599', 'vendor/d3-overview.mjs?v=599', 'i18n.js?v=599', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo.png',
  'js/agent-catalog.js?v=599', 'js/core.js?v=599', 'js/fusion.js?v=599', 'js/gate.js?v=599', 'js/auth.js?v=599', 'js/hub-mobile.js?v=599', 'js/net.js?v=599', 'js/computer-connection.js?v=599', 'js/command-transport.js?v=599', 'js/desktop-operations.js?v=599', 'js/connection-resume.js?v=599', 'js/session-selection.js?v=599', 'js/relay-events.js?v=599', 'js/source-ref.js?v=599', 'js/peers.js?v=599', 'js/phone-control.js?v=599', 'js/sheet-core.js?v=599', 'js/sheet-agents.js?v=599', 'js/sheet-menus.js?v=599', 'js/sheet-devices.js?v=599', 'js/sheet-usage.js?v=599', 'js/sheet-main-menu.js?v=599', 'js/notify.js?v=599', 'js/mode.js?v=599', 'js/chat.js?v=599',
  'js/chat-transcript.js?v=599', 'js/history.js?v=599', 'js/files.js?v=599', 'js/screen.js?v=599',   'js/terminal.js?v=599', 'js/composer-operations.js?v=599', 'js/composer.js?v=599', 'js/voice.js?v=599', 'js/local-voice.js?v=599', 'js/voice-worklet.js?v=599',
  'js/transfer.js?v=599', 'js/scanner.js?v=599',
  'js/latency.js?v=599', 'js/image-editor.js?v=599', 'js/ra-core-ui.js?v=599', 'js/overview.js?v=599',
  'markdown-it/markdown-it-15.0.3.min.js', 'js/markdown.js?v=599',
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
  'logo-agy.svg?v=599', 'logo-claude-dark.svg', 'logo-claude-light.svg',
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
