/* global self, caches, Response, indexedDB, setTimeout, clearTimeout */
const fallback = 'Напоминание в ZaPlani';

// The worker only handles notifications. Existing installations can switch without
// closing every app window or resubscribing.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));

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
