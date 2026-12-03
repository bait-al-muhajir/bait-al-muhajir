/* Bait Al Muhajir POS – shows phone notifications (also when the app is closed). It does not cache anything. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {title: "Bait Al Muhajir POS", body: e.data ? e.data.text() : ""}; }
  e.waitUntil(self.registration.showNotification(d.title || "Bait Al Muhajir POS", {
    body: d.body || "", tag: d.tag || "pos", renotify: true, requireInteraction: true,
    icon: "icon-192.png", badge: "icon-192.png", vibrate: [300, 120, 300, 120, 300], data: {url: "pos.html"}
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: "window", includeUncontrolled: true}).then(list => {
    const c = list.find(w => w.url.includes("pos.html"));
    return c ? c.focus() : self.clients.openWindow("pos.html");
  }));
});
