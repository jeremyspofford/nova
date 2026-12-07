import { describe, expect, it } from "vitest";
import { cleanToken, createTokenStore } from "../auth.ts";

class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

describe("token store", () => {
  it("keeps the token in the given (session) storage and forgets it on clear", () => {
    const storage = new MemoryStorage();
    const store = createTokenStore(() => storage as unknown as Storage);
    expect(store.get()).toBeNull();
    store.set("tok");
    expect(storage.getItem("nova-hub-token")).toBe("tok");
    expect(createTokenStore(() => storage as unknown as Storage).get()).toBe("tok");
    store.clear();
    expect(store.get()).toBeNull();
    expect(storage.getItem("nova-hub-token")).toBeNull();
  });
  it("blocked storage: the token lives in memory", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    } as unknown as Storage;
    const store = createTokenStore(() => blocked);
    store.set("tok");
    expect(store.get()).toBe("tok");
    store.clear();
    expect(store.get()).toBeNull();
  });
});

describe("cleanToken", () => {
  it("drops surrounding space and a copied Bearer prefix", () => {
    expect(cleanToken("  abc123\n")).toBe("abc123");
    expect(cleanToken("Bearer abc123")).toBe("abc123");
  });
});
