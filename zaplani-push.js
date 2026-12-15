/* global self, caches, Response */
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
    self.registration.showNotification('Напоминание в ZaPlani', { tag: id, data: { id } }),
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
