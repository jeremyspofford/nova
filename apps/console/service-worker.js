// Nova's service worker. It keeps one copy of the app's own files (the shell),
// so the installed app opens at once and, with the hub out of reach, opens to
// the app's own "The hub is not answering" screen.
//
// It never keeps anything else. The copy is written in one place (install),
// from the list the build puts in (pwa.ts); a request for anything not on that
// list (/api, /health, reply streams) is not touched at all and goes straight
// to the hub. There is no offline data.
//
// Updating: the list is in this file, so each build's file differs and the
// browser installs it. Every file's hash is checked, so a copy is one whole
// build or nothing. A new worker takes over at once and deletes the old copy;
// the app then offers to reload (src/app-update.ts).

/** Path -> the hash fetch() checks ("sha256-..."). Written by the build. */
const SHELL = self.__SHELL__;
const PREFIX = "nova-shell-";
const CACHE = `${PREFIX}${self.__VERSION__}`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(Object.entries(SHELL).map(([path, integrity]) => new Request(path, { integrity, cache: "no-cache", credentials: "omit" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || !Object.hasOwn(SHELL, url.pathname)) return;
  event.respondWith(
    (async () => {
      // The browser may have thrown the copy away: then it is the hub's answer, or none.
      const kept = await (await caches.open(CACHE)).match(url.pathname);
      return kept ?? fetch(request);
    })(),
  );
});
