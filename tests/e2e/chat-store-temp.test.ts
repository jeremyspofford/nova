// The chat store's atomic writes leave no message text behind in .tmp/:
// temp files are named by ids Nova made, a failed write removes its temp
// file, open() empties .tmp/, deleting a message removes any temp copy of it,
// and errors and logs carry codes only (no paths, no text).

import { chmodSync, existsSync, watch, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatStore } from "@nova/core/chat/store";
import { validateJournalEntry } from "@nova/shared/memory-validator";

const OWNER = { kind: "owner" as const, id: "jeremy" };
const SESSION = { namespace: "personal", project: "general", machine: "beelink", task: "chat", seatId: "claude-api", agent: "litellm", account: "nova-gateway", createdBy: OWNER, seatReason: "test", consideredSeats: ["claude-api"], seatLocation: "cloud" as const, localOnly: false };

let root: string;
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-chat-tmp-"));
  logs = [];
});
afterEach(() => {
  for (const d of [root, join(root, "sessions")]) if (existsSync(d)) chmodSync(d, 0o700);
  rmSync(root, { recursive: true, force: true });
});

const open = () => ChatStore.open({ root, validateJournal: validateJournalEntry, log: (l) => logs.push(l) });
const tmpFiles = () => (existsSync(join(root, ".tmp")) ? readdirSync(join(root, ".tmp")) : []);

describe("chat store temp files", () => {
  it("open() empties .tmp/: a temp file left by a crash can hold message text", async () => {
    mkdirSync(join(root, ".tmp"), { recursive: true });
    writeFileSync(join(root, ".tmp", "s-x.msg-y.0123456789ab.tmp"), "my bank PIN is 4417");
    await open();
    expect(tmpFiles()).toEqual([]);
  });

  it("a failed write removes its temp file and the error carries a code, never a path or the text", async () => {
    const store = await open();
    const s = await store.createSession(SESSION);
    if (!s.ok) throw s.error;
    expect(tmpFiles()).toEqual([]);
    // The session folder refuses the rename: the message cannot land.
    const dir = join(root, "sessions", s.value.id);
    chmodSync(dir, 0o500);
    try {
      const r = await store.append(s.value, { role: "owner", text: "my bank PIN is 4417", author: OWNER });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error.code).toBe("unavailable");
      expect(r.error.message).not.toContain(root);
      expect(r.error.message).not.toContain("4417");
      expect(r.error.message).toMatch(/E[A-Z]+/);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(tmpFiles()).toEqual([]);
    for (const l of logs) expect(l).not.toContain(root);
  });

  it("temp files are named by ids, not by the target file's name", async () => {
    const store = await open();
    const s = await store.createSession(SESSION);
    if (!s.ok) throw s.error;
    // The rename fails, so the temp file is created and removed again; inotify sees its name.
    const seen: string[] = [];
    const dir = join(root, "sessions", s.value.id);
    chmodSync(dir, 0o500);
    const watcher = watch(join(root, ".tmp"), (_e, name) => {
      if (name) seen.push(name);
    });
    try {
      const r = await store.append(s.value, { role: "owner", text: "hello", author: OWNER });
      expect(r.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      watcher.close();
      chmodSync(dir, 0o700);
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const name of seen) {
      expect(name).toMatch(new RegExp(`^${s.value.id}\\.msg-[A-Za-z0-9_-]+\\.[0-9a-f]{12}\\.tmp$`));
      expect(name).not.toContain(".md");
    }
  });

  it("deleting a message removes any temp copy of it", async () => {
    const store = await open();
    const s = await store.createSession(SESSION);
    if (!s.ok) throw s.error;
    const m = await store.append(s.value, { role: "owner", text: "my bank PIN is 4417", author: OWNER });
    if (!m.ok) throw m.error;
    // A temp copy a failed cleanup left behind (written while this store runs).
    writeFileSync(join(root, ".tmp", `${s.value.id}.${m.value.id}.abcdefabcdef.tmp`), "my bank PIN is 4417");
    writeFileSync(join(root, ".tmp", `${s.value.id}.msg-other.abcdefabcdef.tmp`), "another message");
    const d = await store.deleteMessage(s.value, m.value.id, OWNER);
    expect(d.ok).toBe(true);
    expect(tmpFiles()).toEqual([`${s.value.id}.msg-other.abcdefabcdef.tmp`]);
    expect(existsSync(join(root, m.value.path))).toBe(false);
  });

  it("a message file that cannot be read is not taken for deleted", async () => {
    const store = await open();
    const s = await store.createSession(SESSION);
    if (!s.ok) throw s.error;
    const m = await store.append(s.value, { role: "owner", text: "keep me", author: OWNER });
    if (!m.ok) throw m.error;
    chmodSync(join(root, m.value.path), 0o000);
    try {
      const d = await store.deleteMessage(s.value, m.value.id, OWNER);
      expect(!d.ok && d.error.code).toBe("unavailable");
      expect(!d.ok && d.error.message).not.toContain(root);
    } finally {
      chmodSync(join(root, m.value.path), 0o600);
    }
    expect(existsSync(join(root, m.value.path))).toBe(true);
  });
});
