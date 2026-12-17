const fallback = 'Напоминание в ZaPlani';

// The worker shows reminders and keeps the app's own files for a launch without the network.
// It activates at once and never waits for those files: reminders and the first screen come
// first. Existing installations switch without closing every app window or resubscribing.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/*
 * Offline copy of the web build.
 *
 * A web build lists its files with their SHA-256 in zaplani-precache.json
 * (scripts/web-precache.mjs); a development server has no such file, and then nothing is kept.
 * Files are checked against those hashes one by one and put into the cache of their version.
 * The version becomes the one served offline only when every file of it is there, so a deploy
 * caught half-way, a page of one build with files of another, an HTML error page in place of a
 * script or a full disk leave the previous version as it was. The previous version and those of
 * open windows are kept, so a window left open over several deploys can still load its screens.
 * Caches are named by scope: another copy of the app on the same origin keeps its own.
 */
const NAVIGATION_MS = 4000;
const FILE_MS = 30000;
const REFRESH_MS = 4 * 60 * 1000;
const PARALLEL = 3;
const META = 'zaplani-meta';
const scopeUrl = () => self.registration.scope;
const prefix = () => 'zaplani-app ' + scopeUrl() + ' ';
const cacheName = (version) => prefix() + version;
// A path, not a #fragment: the Cache API ignores fragments in its keys.
const manifestKey = (version) => scopeUrl() + '__zaplani-manifest/' + version;

/** Resolves with undefined instead of waiting longer than `ms`; clears its timer either way. */
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readMeta() {
  const saved = await (await caches.open(META)).match(scopeUrl());
  const meta = saved ? await saved.json() : {};
  return {
    current: meta.current ?? null,
    previous: meta.previous ?? null,
    clients: meta.clients ?? {},
  };
}
async function writeMeta(meta) {
  await (await caches.open(META)).put(scopeUrl(), new Response(JSON.stringify(meta)));
}
async function readManifest(version) {
  if (!version) return null;
  const saved = await (await caches.open(META)).match(manifestKey(version));
  return saved ? saved.json() : null;
}

// Manifests in memory for the fetch handler; reset whenever the kept versions change.
let kept;
function keptVersions() {
  return (kept ??= (async () => {
    const meta = await readMeta();
    const versions = [...new Set([meta.current, meta.previous, ...Object.values(meta.clients)])];
    const list = [];
    for (const version of versions) {
      const manifest = await readManifest(version);
      if (manifest) list.push({ version, paths: new Set(manifest.files.map((f) => f.path)) });
    }
    return { meta, list };
  })().catch((error) => {
    kept = undefined;
    throw error;
  }));
}

const isManifest = (m) =>
  m &&
  typeof m.version === 'string' &&
  /^[0-9a-f]{16}$/.test(m.version) &&
  Array.isArray(m.files) &&
  m.files.length > 0 &&
  m.files.every(
    (f) =>
      f &&
      typeof f.path === 'string' &&
      /^[0-9a-f]{64}$/.test(f.sha256) &&
      !f.path.startsWith('/') &&
      !f.path.includes('..') &&
      new URL(f.path, scopeUrl()).href.startsWith(scopeUrl()),
  );

async function sha256(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** One file, checked against its hash: the browser's own copy first, then a fresh download. */
async function download(entry) {
  const url = new URL(entry.path, scopeUrl()).href;
  for (const mode of ['default', 'reload']) {
    const response = await within(fetch(url, { cache: mode, credentials: 'same-origin' }), FILE_MS);
    if (!response?.ok) continue;
    const body = await within(response.arrayBuffer(), FILE_MS);
    if (body && (await sha256(body)) === entry.sha256) {
      const type = response.headers.get('Content-Type');
      return new Response(body, { headers: type ? { 'Content-Type': type } : {} });
    }
  }
  throw new Error('File does not match the build: ' + entry.path);
}

async function fill(cache, files, reuse) {
  const missing = [];
  for (const entry of files) {
    const url = new URL(entry.path, scopeUrl()).href;
    if (!(await cache.match(url))) missing.push({ entry, url });
  }
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const { entry, url } = missing[next++];
      // The same file, by hash, kept for another version: no download.
      const copy = reuse.get(entry.path + ' ' + entry.sha256);
      const response = copy ? ((await (await caches.open(copy)).match(url)) ?? null) : null;
      await cache.put(url, response ?? (await download(entry)));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

async function prune(meta) {
  const open = new Set((await self.clients.matchAll({ type: 'window' })).map((c) => c.id));
  meta.clients = Object.fromEntries(Object.entries(meta.clients).filter(([id]) => open.has(id)));
  const keep = new Set([meta.current, meta.previous, ...Object.values(meta.clients)]);
  await writeMeta(meta);
  for (const name of await caches.keys())
    if (name.startsWith(prefix()) && !keep.has(name.slice(prefix().length)))
      await caches.delete(name);
  const store = await caches.open(META);
  const manifests = manifestKey('');
  for (const request of await store.keys())
    if (request.url.startsWith(manifests) && !keep.has(request.url.slice(manifests.length)))
      await store.delete(request);
}

let refreshing;
/** Brings the offline copy up to the build on the server, or repairs it; never throws. */
function refreshApp() {
  return (refreshing ??= within(
    (async () => {
      const response = await fetch(new URL('zaplani-precache.json', scopeUrl()), {
        cache: 'no-store',
      });
      if (!response.ok) return;
      const manifest = await response.json();
      if (!isManifest(manifest)) return;
      const meta = await readMeta();
      const known = await readManifest(meta.current);
      // Never step back to an older build that a cached copy of the list may still name.
      if (known && manifest.builtAt && known.builtAt && manifest.builtAt < known.builtAt) return;
      const reuse = new Map();
      for (const version of [meta.current, meta.previous]) {
        const old = await readManifest(version);
        for (const f of old?.files ?? []) reuse.set(f.path + ' ' + f.sha256, cacheName(version));
      }
      await (
        await caches.open(META)
      ).put(manifestKey(manifest.version), new Response(JSON.stringify(manifest)));
      await fill(await caches.open(cacheName(manifest.version)), manifest.files, reuse);
      // Every file is there and checked: only now does this version serve offline.
      await (
        await caches.open(META)
      ).put(manifestKey(manifest.version), new Response(JSON.stringify(manifest)));
      const latest = await readMeta();
      if (latest.current !== manifest.version) {
        latest.previous = latest.current;
        latest.current = manifest.version;
      }
      await prune(latest);
      kept = undefined;
    })(),
    REFRESH_MS,
  )
    .catch(() => undefined)
    .finally(() => {
      refreshing = undefined;
    }));
}

/** A window tells which build it runs, by its scripts: that version stays while it is open. */
async function remember(clientId, scripts) {
  if (!clientId || !Array.isArray(scripts)) return;
  const meta = await readMeta();
  for (const version of [meta.current, meta.previous, ...Object.values(meta.clients)]) {
    const manifest = await readManifest(version);
    const paths = new Set(manifest?.files.map((f) => new URL(f.path, scopeUrl()).href) ?? []);
    if (scripts.some((src) => paths.has(src))) {
      meta.clients[clientId] = version;
      await writeMeta(meta);
      kept = undefined;
      return;
    }
  }
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'zaplani-offline') return;
  // The copy first: on a first visit the window's build is known only once it is kept.
  event.waitUntil(
    refreshApp().then(() => remember(event.source?.id, event.data.scripts).catch(() => undefined)),
  );
});

async function shell() {
  try {
    const { meta, list } = (await within(keptVersions(), 1000)) ?? {};
    const current = list?.find((v) => v.version === meta.current);
    if (!current) return undefined;
    return (await (await caches.open(cacheName(current.version))).match(scopeUrl())) ?? undefined;
  } catch {
    return undefined;
  }
}

const offlinePage = () =>
  new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      '<title>ZaPlani</title><p style="font:17px system-ui;margin:40px 24px">' +
      'Нет сети. ZaPlani откроется без сети, когда сохранит свои файлы: откройте его ещё раз при подключении.</p>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );

// The page itself: the network first, so a new build shows as soon as it is out. Whatever the
// network gives within the time left is used if it is the app (200, or GitHub Pages' 404 for a
// deep link) or an ordinary client error; a server error, no network or no full answer in time
// gives the kept page of the current version, which then loads the kept files.
async function page(event) {
  const deadline = Date.now() + NAVIGATION_MS;
  const network = fetch(event.request);
  network.catch(() => undefined); // A late failure after the kept page was given is no error.
  const saved = await shell();
  if (!saved) return network.catch(offlinePage);
  try {
    const answer = await within(network, deadline - Date.now());
    if (answer && answer.status < 500) {
      // The whole page within the same time: headers alone can arrive and the body hang.
      const body = await within(answer.arrayBuffer(), Math.max(0, deadline - Date.now()));
      if (body)
        return new Response(body, {
          status: answer.status,
          statusText: answer.statusText,
          headers: answer.headers,
        });
    }
  } catch {
    // No network: the kept page below.
  }
  return saved;
}

// A build file: the kept copy of a version still in use, or the network. Nothing else is kept.
async function file(request) {
  try {
    const { list } = (await within(keptVersions(), 1000)) ?? {};
    for (const { version, paths } of list ?? []) {
      const path = request.url.slice(scopeUrl().length);
      if (!paths.has(path)) continue;
      const found = await (await caches.open(cacheName(version))).match(request.url);
      if (found) return found;
    }
  } catch {
    // The cache cannot be read: the network as usual.
  }
  return fetch(request);
}

// What the app itself is made of; anything else in the scope is left to the network untouched.
const BUILD =
  /^(_expo\/static\/|assets\/|fonts\/|(manifest\.json|icon\.png|apple-touch-icon\.png|favicon\.ico)$)/;

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const scope = scopeUrl();
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
  const url = new URL(request.url);
  const path = request.url.slice(scope.length).split(/[?#]/)[0];
  if (request.mode === 'navigate') {
    // App routes only: a file of the site (a .json, a .txt) opened by address goes to the network.
    if (/\.[a-z0-9]+$/i.test(path) && !path.endsWith('.html')) return;
    event.respondWith(page(event));
    event.waitUntil(refreshApp());
    return;
  }
  if (
    url.search ||
    request.headers.has('range') ||
    request.headers.has('authorization') ||
    !BUILD.test(path)
  )
    return;
  event.respondWith(file(request));
});

function taskTitle(id, installation, generation, plan) {
  const device = JSON.parse(installation);
  if (device.disabled !== false || device.generation !== (generation ?? null)) return;
  const target = device.targets.find((entry) => entry.id === id);
  if (typeof target?.itemId !== 'string' || !target.itemId || target.review) return;
  const item = JSON.parse(plan).items.find((entry) => entry.id === target.itemId);
  if (item?.status !== 'done' && typeof item?.title === 'string') return item.title.trim();
}

// Read the installation and plan in one snapshot, including the replacement
// marker used by targetFor(). Never create or migrate the app database here.
function localTitle(id) {
  return new Promise((resolve) => {
    let finished = false;
    let tx;
    function finish(title) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(title || fallback);
    }
    const timer = setTimeout(() => {
      finish();
      try {
        tx?.abort();
      } catch {
        // The transaction may have completed while the timeout was queued.
      }
    }, 1000);
    try {
      const open = indexedDB.open('zaplani');
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = open.onblocked = () => finish();
      open.onsuccess = () => {
        const db = open.result;
        try {
          if (finished) return;
          tx = db.transaction('kv', 'readonly');
          const store = tx.objectStore('kv');
          const installation = store.get('zaplani-push-installation-v1');
          const generation = store.get('zaplani-plan-generation');
          const plan = store.get('zaplani-state');
          tx.onabort = tx.onerror = () => finish();
          tx.oncomplete = () => {
            if (finished) return;
            try {
              finish(taskTitle(id, installation.result, generation.result, plan.result));
            } catch {
              finish();
            }
          };
        } catch {
          finish();
        } finally {
          db.close();
        }
      };
    } catch {
      finish();
    }
  });
}

// A notification must be visible immediately on iOS. Never display text from the network.
self.addEventListener('push', (event) => {
  let id;
  try {
    const value = event.data.json().id;
    if (typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)) id = value;
  } catch {
    // Even a malformed payload gets a neutral notification.
  }
  event.waitUntil(
    (id ? localTitle(id) : Promise.resolve(fallback)).then((title) =>
      self.registration.showNotification(title, { tag: id, data: { id } }),
    ),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openReminder(event.notification.data?.id));
});

async function openReminder(id) {
  const scope = self.registration.scope;
  // iOS may open the manifest start URL. Leave a short-lived handoff for a cold launch
  // or for an existing window whose router hasn't mounted yet.
  if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) {
    try {
      const cache = await caches.open('zaplani-notification-click');
      await cache.put(scope, new Response(JSON.stringify({ id, time: Date.now() })));
    } catch {
      // A focused client can still receive the message.
    }
  }
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find((client) => client.url.startsWith(scope));
  if (existing) {
    existing.postMessage({ type: 'zaplani-reminder', id });
    try {
      await existing.focus();
      return;
    } catch {
      // A suspended window can disappear between matchAll and focus.
    }
  }
  await self.clients.openWindow(scope);
}
