// Offline support: keep a copy of the app's own files so an installed app opens with no network.
// Online, every file comes fresh from the network (so a new release shows up at once) and the copy is updated;
// offline, or on a network too slow to answer within a few seconds, the copy is served instead.
// Google's sign-in and Drive requests are never cached: they go straight to the network.

const CACHE = "vanilla-register";
const FILES = [
  "./",
  "index.html",
  "style.css",
  "app.js",
  "history.js",
  "sync.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png",
];
const NETWORK_WAIT = 4000; // ms before a slow network gives way to the saved copy

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  event.respondWith(fromNetworkElseCache(req));
});

async function fromNetworkElseCache(req) {
  const cache = await caches.open(CACHE);
  const key = req.mode === "navigate" ? new URL("./", location).href : req; // any page load is the app
  const network = fetch(req, { cache: "no-cache" }).then((res) => {
    if (res.ok) cache.put(key, res.clone());
    return res;
  });
  const saved = await cache.match(key, { ignoreSearch: true });
  if (!saved) return network;
  const slow = new Promise((resolve) => setTimeout(() => resolve(saved), NETWORK_WAIT));
  return Promise.race([network.catch(() => saved), slow]);
}
