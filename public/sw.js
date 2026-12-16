// Cdrive Web Push Service Worker
// basePath destekli: tüm ikon ve varsayılan hedef yollar self.registration.scope üzerinden çözülür.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      try {
        data = { body: event.data.text() };
      } catch {
        data = {};
      }
    }
  }

  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : "Cdrive";
  const body = typeof data.body === "string" && data.body.trim() ? data.body.trim() : "Yeni bir bildiriminiz var.";
  const rawUrl = typeof data.url === "string" ? data.url : "";
  // Güvenlik: yalnız aynı origin'e ait göreli yol kabul edilir (açık yönlendirme engeli).
  const safePath = rawUrl.startsWith("/") && !rawUrl.startsWith("//") ? rawUrl : null;
  const targetUrl = safePath
    ? new URL(safePath, self.location.origin).href
    : new URL("./drive", self.registration.scope).href;
  const icon = new URL("./icon-192.png", self.registration.scope).href;

  const options = {
    body,
    icon,
    badge: icon,
    data: { url: targetUrl },
  };
  if (typeof data.tag === "string" && data.tag) {
    options.tag = data.tag;
    options.renotify = true;
  }

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const fallback = new URL("./drive", self.registration.scope).href;
  let targetUrl = fallback;
  const raw = event.notification.data && event.notification.data.url;
  if (typeof raw === "string") {
    try {
      const parsed = new URL(raw, self.location.origin);
      if (parsed.origin === self.location.origin) {
        targetUrl = parsed.href;
      }
    } catch {
      // geçersiz adres — varsayılan sürücü sayfasına düş
    }
  }

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.registration.scope) && "focus" in client) {
          if ("navigate" in client && client.url !== targetUrl) {
            return client.navigate(targetUrl).then((navigated) => (navigated || client).focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
