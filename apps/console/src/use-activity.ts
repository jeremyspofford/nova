// The Activity store, kept fresh while signed in: the hub's events, every
// refresh of the console the hub answers (`answered`, App.tsx), and, while an
// Activity page is shown, a faster timer and at once when the tab or the
// network comes back.

import { useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { ActivityStore, POLL_MS, STALE_AFTER_MS } from "./activity-store.ts";
import type { ActivityState } from "./activity-store.ts";
import type { HubClient, HubProblem } from "./api.ts";

export function useActivity(client: HubClient, signedIn: boolean, watching: boolean, answered: number, onProblem: (p: HubProblem) => void): { store: ActivityStore; state: ActivityState; tooOld: boolean } {
  const store = useMemo(() => new ActivityStore(client, onProblem), [client, onProblem]);
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const [, look] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (!signedIn) return;
    const stop = new AbortController();
    void store.follow(stop.signal);
    return () => {
      stop.abort();
      store.reset();
    };
  }, [store, signedIn]);

  useEffect(() => {
    if (signedIn) void store.refresh();
  }, [store, signedIn, watching, answered]);

  useEffect(() => {
    if (!signedIn || !watching) return;
    const visible = () => document.visibilityState === "visible";
    const t = setInterval(() => {
      look();
      if (visible()) void store.refresh();
    }, POLL_MS);
    const onBack = () => {
      look();
      if (visible()) void store.refresh();
    };
    document.addEventListener("visibilitychange", onBack);
    addEventListener("online", onBack);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onBack);
      removeEventListener("online", onBack);
    };
  }, [store, signedIn, watching]);

  return { store, state, tooOld: state.views !== null && Date.now() - state.fetchedAt > STALE_AFTER_MS };
}
