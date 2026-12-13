// Where the console keeps the hub sign-in token.
//
// The owner pastes the token once on the sign-in screen (the hub prints it
// when it starts with --dev-auth and keeps it in <dataDir>/dev-auth-token).
// The hub never hands the token to a page: a page that could fetch it
// unauthenticated would let any page on this machine sign in.
//
// It is kept in sessionStorage: this tab only, gone when the tab closes, never
// sent anywhere but the hub's Authorization header. The dev token changes each
// time the hub starts, so keeping it longer would buy nothing.
// Storage can be blocked (private window): then the token lives in memory
// until the page reloads.

const KEY = "nova-hub-token";

export interface TokenStore {
  get(): string | null;
  set(token: string): void;
  clear(): void;
}

export function createTokenStore(storage: () => Storage | undefined = () => globalThis.sessionStorage): TokenStore {
  let memory: string | null = null;
  const read = (): string | null => {
    try {
      return storage()?.getItem(KEY) ?? null;
    } catch {
      return null;
    }
  };
  return {
    get: () => memory ?? read(),
    set(token) {
      memory = token;
      try {
        storage()?.setItem(KEY, token);
      } catch {
        // Blocked storage: memory only.
      }
    },
    clear() {
      memory = null;
      try {
        storage()?.removeItem(KEY);
      } catch {
        // Nothing stored.
      }
    },
  };
}

/**
 * Whether this page is open somewhere else than on the hub's own machine (a
 * phone on the tailnet). The hub's only sign-in so far is the dev token, and
 * the hub takes that only from its own machine (core/hub/auth.ts), so a token
 * is never asked for, or sent, from anywhere else.
 */
export function awayFromHub(hostname: string = globalThis.location?.hostname ?? ""): boolean {
  return !["", "localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/** A pasted token as the hub expects it: no surrounding space, no "Bearer " the owner may have copied along. */
export function cleanToken(pasted: string): string {
  return pasted.trim().replace(/^bearer\s+/i, "").trim();
}
