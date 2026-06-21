/**
 * Enderperl Service Worker
 *
 * TWO notification paths:
 *
 * 1. Tab open / backgrounded:
 *    The main app posts { type: 'INCOMING_CALL', from } via postMessage.
 *    SW shows a Notification with Accept / Decline action buttons.
 *
 * 2. Browser fully closed (or tab not open):
 *    The server sends a Web Push (RFC 8030) after encrypting the payload
 *    with the device's subscription keys.  The SW receives a 'push' event,
 *    reads the JSON payload, and shows the same Notification.
 *
 * In both cases tapping the notification buttons posts back to the app tab
 * (opening it first if needed) via SW_CALL_ACCEPT / SW_CALL_DECLINE.
 */

const CACHE_NAME = 'enderperl-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ── Server-sent Web Push event (browser closed) ──────────────────────────────
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {}

  if (data.type === 'INCOMING_CALL') {
    event.waitUntil(showCallNotification(data.from, data.department));
  }
});

// ── Message from the in-page app (tab open) ──────────────────────────────────
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === 'INCOMING_CALL') {
    showCallNotification(data.from, data.department);
  } else if (data.type === 'DISMISS_CALL_NOTIFICATION') {
    dismissCallNotification();
  }
});

// ── Notification display ──────────────────────────────────────────────────────
const CALL_TAG = 'enderperl-incoming-call';

async function showCallNotification(from, department) {
  await dismissCallNotification(); // avoid stacking

  const deptLabel = department ? ` (${department})` : '';
  const options = {
    body: `Tap to open Enderperl and accept or decline.`,
    icon: '/icon-192.png',
    badge: '/icon-72.png',
    tag: CALL_TAG,
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [400, 150, 400, 150, 400, 600, 400, 150, 400, 150, 400],
    actions: [
      { action: 'accept',  title: '✅ Accept'  },
      { action: 'decline', title: '❌ Decline' }
    ],
    data: { from, department }
  };

  try {
    await self.registration.showNotification(
      `📞 Incoming call from ${from}${deptLabel}`,
      options
    );
  } catch (err) {
    console.warn('[sw] showNotification failed:', err);
  }
}

async function dismissCallNotification() {
  const notifs = await self.registration.getNotifications({ tag: CALL_TAG });
  notifs.forEach(n => n.close());
}

// ── Notification interaction ──────────────────────────────────────────────────
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const action = event.action; // 'accept' | 'decline' | '' (body tap)
  const { from, department } = event.notification.data || {};

  if (action === 'decline') {
    broadcastToClients({ type: 'SW_CALL_DECLINE', from });
    return;
  }

  // Accept button OR body tap → focus/open the app tab
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        const existing = clients.find(c => c.url && c.url.startsWith(self.registration.scope));
        if (existing) {
          existing.focus();
          if (action === 'accept') existing.postMessage({ type: 'SW_CALL_ACCEPT', from });
        } else {
          self.clients.openWindow(self.registration.scope).then((win) => {
            if (win && action === 'accept') {
              // Page needs a moment to boot before it can handle the message.
              setTimeout(() => win.postMessage({ type: 'SW_CALL_ACCEPT', from }), 1800);
            }
          });
        }
      })
  );
});

// Notification dismissed (swiped away) → treat as decline
self.addEventListener('notificationclose', (event) => {
  if (event.notification.tag !== CALL_TAG) return;
  const { from } = event.notification.data || {};
  broadcastToClients({ type: 'SW_CALL_DECLINE', from });
});

function broadcastToClients(msg) {
  self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then(clients => clients.forEach(c => c.postMessage(msg)));
}
