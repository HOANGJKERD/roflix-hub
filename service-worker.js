/**
 * RoFlix Service Worker — optimized
 * - Shell: precache critical routes
 * - HTML: network-first (always prefer deploy mới)
 * - JS/CSS/manifest: stale-while-revalidate
 * - Same-origin images/fonts: cache-first + size limit
 * - /api/* + /admin*: network-only (never cache)
 */
const SW_VERSION = 'v11';
const SHELL_CACHE = 'roflix-shell-' + SW_VERSION;
const STATIC_CACHE = 'roflix-static-' + SW_VERSION;
const RUNTIME_CACHE = 'roflix-runtime-' + SW_VERSION;
const KNOWN_CACHES = [SHELL_CACHE, STATIC_CACHE, RUNTIME_CACHE];

const APP_SHELL = [
  '/',
  '/index.html',
  '/roaudio.html',
  '/robong.html',
  '/manifest.webmanifest',
  '/icons/roflix-icon.svg',
  '/css/pwa-update-notice.css'
];

const RUNTIME_MAX_ENTRIES = 80;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Không để 1 asset lỗi làm hỏng toàn bộ install
    await Promise.all(
      APP_SHELL.map(async (url) => {
        try {
          const res = await fetch(url, { cache: 'no-store' });
          if (res && res.ok) await cache.put(url, res);
        } catch (_) {}
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => !KNOWN_CACHES.includes(key) && key.startsWith('roflix-'))
        .map((key) => caches.delete(key))
    );

    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.enable(); } catch (_) {}
    }

    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'ROFLIX_SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'ROFLIX_CLEAR_CACHES') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('roflix-')).map((k) => caches.delete(k))
      );
      // Báo client để reload
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach((client) => client.postMessage({ type: 'ROFLIX_CACHES_CLEARED' }));
    })());
  }
});

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

function shouldBypass(url) {
  const path = url.pathname;
  if (path.startsWith('/api/')) return true;
  if (path === '/admin.html' || path.startsWith('/admin/')) return true;
  // Auth / dynamic backends never through SW cache
  if (path.startsWith('/_vercel/')) return true;
  return false;
}

function isHtmlRequest(req, url) {
  return req.mode === 'navigate' || pathEndsWith(url, '.html');
}

function isStaticAsset(url) {
  return (
    pathEndsWith(url, '.js') ||
    pathEndsWith(url, '.css') ||
    pathEndsWith(url, '.webmanifest') ||
    pathEndsWith(url, '.json') ||
    pathEndsWith(url, '.map')
  );
}

function isRuntimeMedia(url) {
  return (
    pathEndsWith(url, '.svg') ||
    pathEndsWith(url, '.png') ||
    pathEndsWith(url, '.jpg') ||
    pathEndsWith(url, '.jpeg') ||
    pathEndsWith(url, '.webp') ||
    pathEndsWith(url, '.gif') ||
    pathEndsWith(url, '.woff') ||
    pathEndsWith(url, '.woff2') ||
    pathEndsWith(url, '.ttf')
  );
}

function pathEndsWith(url, ext) {
  return url.pathname.toLowerCase().endsWith(ext);
}

async function putWithLimit(cacheName, request, response, maxEntries) {
  if (!response || !response.ok || response.type === 'opaque') return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(request, response);
    if (!maxEntries) return;
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    // Xóa entry cũ nhất (FIFO)
    const overflow = keys.length - maxEntries;
    for (let i = 0; i < overflow; i++) {
      await cache.delete(keys[i]);
    }
  } catch (_) {}
}

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request, { cache: 'no-store' });
    if (fresh && fresh.ok) {
      const clone = fresh.clone();
      cache.put(cacheKey || request, clone).catch(() => {});
    }
    return fresh;
  } catch (err) {
    const cached = await cache.match(cacheKey || request);
    if (cached) return cached;
    // Fallback shell
    const shell = await cache.match('/index.html');
    if (shell) return shell;
    throw err;
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then((res) => {
      if (res && res.ok) {
        const clone = res.clone();
        putWithLimit(cacheName, request, clone, RUNTIME_MAX_ENTRIES);
      }
      return res;
    })
    .catch(() => null);

  if (cached) {
    // Cập nhật nền, trả cache ngay
    networkPromise.catch(() => {});
    return cached;
  }

  const fresh = await networkPromise;
  if (fresh) return fresh;
  return new Response('', { status: 504, statusText: 'Offline' });
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      putWithLimit(cacheName, request, res.clone(), RUNTIME_MAX_ENTRIES);
    }
    return res;
  } catch (err) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return;
  }

  // Chỉ can thiệp same-origin
  if (!isSameOrigin(url)) return;
  if (shouldBypass(url)) return;

  // Navigation preload cho HTML
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const preload = await event.preloadResponse;
        if (preload) {
          const cache = await caches.open(SHELL_CACHE);
          // Cache the exact navigation URL, not every page under /index.html.
          cache.put(request, preload.clone()).catch(() => {});
          return preload;
        }
      } catch (_) {}
      return networkFirst(request, request);
    })());
    return;
  }

  if (isHtmlRequest(request, url)) {
    event.respondWith(networkFirst(request, request));
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(staleWhileRevalidate(request, STATIC_CACHE));
    return;
  }

  if (isRuntimeMedia(url)) {
    event.respondWith(cacheFirst(request, RUNTIME_CACHE));
    return;
  }

  // Mặc định: network, cache lại nếu OK
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          putWithLimit(RUNTIME_CACHE, request, res.clone(), RUNTIME_MAX_ENTRIES);
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        return cached || new Response('', { status: 504, statusText: 'Offline' });
      })
  );
});
