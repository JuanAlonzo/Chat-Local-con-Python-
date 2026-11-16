const CACHE_NAME = "chatlocal-v1";
const APP_SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/pwa-192.png",
  "/pwa-512.png",
  "/vite.svg",
];

// Instalación del Service Worker y precaching del shell esencial
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch((err) => console.warn("SW install cache warning:", err))
  );
});

// Activación y limpieza de caches antiguos
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) => {
        return Promise.all(
          cacheNames.map((name) => {
            if (name !== CACHE_NAME) {
              return caches.delete(name);
            }
          })
        );
      })
      .then(() => self.clients.claim())
  );
});

// Estrategia de Fetch: Network-first para APIs y WebSockets; Cache-first para assets estáticos
self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Ignorar métodos no GET y conexiones WebSocket
  if (
    request.method !== "GET" ||
    request.url.startsWith("ws://") ||
    request.url.startsWith("wss://")
  ) {
    return;
  }

  const url = new URL(request.url);

  // Peticiones de API o subida: siempre intentar red primero
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/upload")) {
    event.respondWith(
      fetch(request).catch(() => {
        return new Response(
          JSON.stringify({ error: "Modo fuera de línea" }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }
        );
      })
    );
    return;
  }

  // Assets estáticos de Vite y archivos públicos: Stale-While-Revalidate
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (
            networkResponse &&
            networkResponse.status === 200 &&
            networkResponse.type === "basic"
          ) {
            const responseToCache = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, responseToCache);
            });
          }
          return networkResponse;
        })
        .catch(() => cachedResponse);

      return cachedResponse || fetchPromise;
    })
  );
});
