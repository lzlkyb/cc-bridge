/* No cache, fetch interception, push subscription or stored credentials. */
self.addEventListener("install", function (event) { event.waitUntil(self.skipWaiting()); });
self.addEventListener("activate", function (event) { event.waitUntil(self.clients.claim()); });
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var sessionId = event.notification.data && event.notification.data.sessionId;
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 || /[\x00-\x1f\x7f]/.test(sessionId)) return;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clients) {
    // Only the non-sensitive destination survives a cold start; credentials stay in the paired page.
    var page = clients.find(function (client) { var url = new URL(client.url); return url.origin === self.location.origin && ["/", "/pair", "/pair/", "/index.html"].indexOf(url.pathname) >= 0; });
    if (!page) return self.clients.openWindow("/#session=" + encodeURIComponent(sessionId));
    return page.focus().then(function () { page.postMessage({ type: "ccb:activity", sessionId: sessionId }); });
  }));
});
