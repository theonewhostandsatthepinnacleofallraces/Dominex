// DOMINEX service worker: offline shell and push notifications
const CACHE = 'dominex-v3';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api') || u.pathname.startsWith('/img')) return;
  e.respondWith(fetch(r).then(res => { const c = res.clone(); caches.open(CACHE).then(x => x.put(r, c)); return res; }).catch(() => caches.match(r)));
});
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch (x) { d = { title: 'DOMINEX', body: e.data ? e.data.text() : '' }; }
  const tasks = [self.registration.showNotification(d.title || 'DOMINEX', { body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', vibrate: [120, 60, 120], tag: 'dx-' + Date.now(), data: { url: d.url || '/' } })];
  try { if (self.navigator && self.navigator.setAppBadge) tasks.push(self.navigator.setAppBadge(d.unread || 1)); } catch (x) {}
  e.waitUntil(Promise.all(tasks));
});
self.addEventListener('notificationclick', e => {
  e.notification.close(); const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(l => {
    for (const c of l) if ('focus' in c) { c.postMessage({ go: url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
