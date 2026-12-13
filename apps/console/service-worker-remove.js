// The way out, should a service worker ever go wrong: built in place of Nova's
// own (npm run build -w @nova/console -- --mode remove-worker), it deletes the
// copy of the app and unregisters itself, so every load comes from the hub. It
// answers no request. The next ordinary build installs the usual one again.

self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name.startsWith("nova-shell-")) await caches.delete(name);
      await self.registration.unregister();
    })(),
  );
});
