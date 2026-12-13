// Keeps the installed app from staying on an old version.
//
// The service worker (service-worker.js) opens the app from its own copy, so
// after the hub got a newer console the copy is old until the browser looks.
// A browser looks when the app is opened; an installed app on a phone can stay
// open for weeks, so this also looks each time it comes back to the front, and
// every hour. A newer worker takes over by itself once it has its whole copy;
// the page that is open then offers to reload. Nothing is reloaded by itself:
// the owner may be reading or typing.

const LOOK_MS = 60 * 60_000;

export interface AppUpdate {
  subscribe: (changed: () => void) => () => void;
  /** A newer version is ready: the next load of the page is it. */
  ready: () => boolean;
}

export function createAppUpdate(sw: ServiceWorkerContainer, doc: Document = document): AppUpdate {
  const listeners = new Set<() => void>();
  let ready = false;
  // The first worker to control a page that came without one is no update.
  let controlled = sw.controller !== null;
  sw.addEventListener("controllerchange", () => {
    if (controlled) {
      ready = true;
      for (const l of listeners) l();
    }
    controlled = true;
  });
  // updateViaCache: the worker's own file is always asked of the hub. A failed look (the hub is off) is tried again at the next.
  sw.register("/sw.js", { updateViaCache: "none" }).then(
    (registration) => {
      const look = () => void registration.update().catch(() => {});
      doc.addEventListener("visibilitychange", () => doc.visibilityState === "visible" && look());
      setInterval(look, LOOK_MS);
    },
    () => {}, // No worker here (a private window): the app works, opened from the hub each time.
  );
  return {
    subscribe: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    ready: () => ready,
  };
}
