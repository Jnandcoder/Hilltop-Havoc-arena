const CACHE_NAME = "hilltop-havoc-v3";
const APP_SHELL = [
  "/offline.html",
  "/static/manifest.webmanifest",
  "/static/icon.svg",
  "/static/game.js",
  "/static/socket.io.min.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((name) => name.startsWith("hilltop-havoc-") && name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;

  const url = new URL(request.url);
  const isNetworkFirst =
    request.mode === "navigate" ||
    ["document", "script", "style"].includes(request.destination) ||
    /\.(html|js|css)$/i.test(url.pathname);

  if (isNetworkFirst) {
    const networkResponse = fetch(request);
    event.waitUntil(
      networkResponse.then((response) => {
        if (!response.ok) return;
        return caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
      }, () => undefined)
    );
    event.respondWith(
      networkResponse.catch((error) => caches.match(request).then((cached) => {
        if (cached) return cached;
        if (request.mode === "navigate") return caches.match("/offline.html");
        throw error;
      }))
    );
    return;
  }

  if (APP_SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        });
      })
    );
  }
});
