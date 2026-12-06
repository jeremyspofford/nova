// Contract suite for contracts/ports/memory.port.ts. Every memory port
// implementation runs these identical cases:
//
//   memoryContract("file store", (bus) => FileMemoryStore.open({ ..., bus }));
//
// The factory gets a recording event bus so the suite can check the
// memory.written / memory.deleted events. The recorder publishes through the
// real validating bus (core/hub InProcessEventBus + the contract event
// validator), so an event that breaks its schema is caught here: a validating
// bus refuses it and nothing is delivered, which would otherwise go unseen. What an implementation keeps on
// disk is checked by its own tests (e.g. tests/e2e/memory-store.test.ts).

import { describe, expect, it } from "vitest";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import type { EventBusPort, EventFilter, EventHandler } from "@nova/contracts/ports/event-bus.port";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { validateEvent } from "@nova/shared/event-validator";
import type { MemoryPort, MemoryScope } from "@nova/contracts/ports/memory.port";
import { provenance } from "../../fixtures/memory/records.ts";

/** The real validating bus, recording what it accepted and what it refused. */
export class RecordingBus implements EventBusPort {
  readonly events: BaseEvent[] = [];
  readonly rejected: { type: string; message: string }[] = [];
  readonly #bus = new InProcessEventBus({ validate: validateEvent });

  async publish(event: BaseEvent) {
    const r = await this.#bus.publish(event);
    if (r.ok) this.events.push(structuredClone(event));
    else this.rejected.push({ type: event.type, message: `${r.error.message} ${JSON.stringify(r.error.details)}` });
    return r;
  }
  subscribe(filter: EventFilter, handler: EventHandler) {
    return this.#bus.subscribe(filter, handler);
  }
  health() {
    return this.#bus.health();
  }
}

const OWNER = { kind: "owner" as const, id: "jeremy" };
const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const EVERYTHING: MemoryScope = { namespaces: ["personal", "client", "vividcloud"] };

export function memoryContract(name: string, makeMemory: (bus: EventBusPort) => Promise<MemoryPort>): void {
  describe(`memory contract: ${name}`, () => {
    async function setup() {
      const bus = new RecordingBus();
      const memory = await makeMemory(bus);
      const write = async (namespace: string, title: string, body: string, scope: MemoryScope = EVERYTHING) => {
        const r = await memory.write(scope, { namespace, title, body, tags: ["hardware"], provenance: provenance(namespace) });
        if (!r.ok) throw r.error;
        return r.value;
      };
      return { bus, memory, write };
    }

    it("writes a record with its provenance and reads it back", async () => {
      const { memory, write, bus } = await setup();
      const rec = await write("personal", "Beelink is the always-on hub", "The Beelink mini PC is the always-on hub.");
      expect(rec.deletion).toEqual({ state: "active" });
      expect(rec.provenance).toEqual(provenance("personal"));
      expect(rec.namespace).toBe("personal");
      const back = await memory.read(PERSONAL, rec.id);
      expect(back.ok && back.value.body).toBe("The Beelink mini PC is the always-on hub.");
      expect(back.ok && back.value.title).toBe("Beelink is the always-on hub");
      expect(back.ok && back.value.provenance).toEqual(provenance("personal"));
      const ev = bus.events.find((e) => e.type === "memory.written");
      expect(ev?.namespace).toBe("personal");
      expect(ev?.payload).toEqual({ recordId: rec.id });
      expect(JSON.stringify(ev)).not.toContain("mini PC");
    });

    it("refuses a write without provenance, or with another namespace's provenance", async () => {
      const { memory } = await setup();
      const noProv = await memory.write(PERSONAL, { namespace: "personal", body: "x" } as never);
      expect(!noProv.ok && noProv.error.code).toBe("invalid-input");
      const wrong = await memory.write(PERSONAL, { namespace: "personal", body: "x", provenance: provenance("vividcloud") });
      expect(!wrong.ok && wrong.error.code).toBe("invalid-input");
      const l = await memory.list(PERSONAL);
      expect(l.ok && l.value).toEqual([]);
    });

    it("updates a record in place by id", async () => {
      const { memory, write } = await setup();
      const rec = await write("personal", "The Dell", "The Dell XPS 8960 is tailnet node 8950.");
      const upd = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "The Dell XPS 8960 is tailnet node 8950 and has the RTX card.", provenance: provenance("personal", "chat-2026-12-06") });
      expect(upd.ok && upd.value.id).toBe(rec.id);
      const back = await memory.read(PERSONAL, rec.id);
      expect(back.ok && back.value.body).toContain("RTX card");
      // Provenance says where the memory came from: an update keeps it and records the edit separately.
      expect(back.ok && back.value.provenance).toEqual(rec.provenance);
      expect(back.ok && back.value.lastEdit).toMatchObject({ author: provenance("personal").author, source: { kind: "conversation", ref: "chat-2026-12-06" } });
      const merged = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "body only", provenance: provenance("personal") });
      expect(merged.ok && merged.value.title).toBe("The Dell");
      const cleared = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "body only", provenance: provenance("personal"), clear: ["title"] });
      expect(cleared.ok && cleared.value.title).toBeUndefined();
      const stale = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "y", provenance: provenance("personal"), expectedContentSha256: "0".repeat(64) });
      expect(!stale.ok && stale.error.code).toBe("conflict");
      const missing = await memory.write(PERSONAL, { id: "m-nope", namespace: "personal", body: "x", provenance: provenance("personal") });
      expect(!missing.ok && missing.error.code).toBe("not-found");
      const move = await memory.write(EVERYTHING, { id: rec.id, namespace: "vividcloud", body: "x", provenance: provenance("vividcloud") });
      expect(!move.ok && move.error.code).toBe("conflict");
    });

    it("namespace isolation: a caller never sees or touches another namespace", async () => {
      const { memory, write } = await setup();
      const acme = await write("client/acme", "Acme VPN", "Acme's VPN uses WireGuard on port 51820.");
      const mine = await write("personal", "Beelink", "The Beelink is the always-on hub.");

      const denied = await memory.write(PERSONAL, { namespace: "client/acme", body: "x", provenance: provenance("client/acme") });
      expect(!denied.ok && denied.error.code).toBe("permission-denied");

      const read = await memory.read(PERSONAL, acme.id);
      expect(!read.ok && read.error.code).toBe("not-found");
      const del = await memory.delete(PERSONAL, acme.id, OWNER);
      expect(!del.ok && del.error.code).toBe("not-found");
      const upd = await memory.write(PERSONAL, { id: acme.id, namespace: "personal", body: "x", provenance: provenance("personal") });
      expect(!upd.ok && upd.error.code).toBe("not-found");

      const list = await memory.list(PERSONAL);
      expect(list.ok && list.value.map((r) => r.id)).toEqual([mine.id]);
      const search = await memory.search(PERSONAL, { text: "WireGuard" });
      expect(search.ok && search.value).toEqual([]);
      const narrowed = await memory.list(PERSONAL, { namespace: "client" });
      expect(!narrowed.ok && narrowed.error.code).toBe("permission-denied");

      // A parent namespace covers its children.
      const client = await memory.search({ namespaces: ["client"] }, { text: "WireGuard" });
      expect(client.ok && client.value.map((h) => h.record.id)).toEqual([acme.id]);
      const none = await memory.list({ namespaces: [] });
      expect(none.ok && none.value).toEqual([]);
    });

    it("lists newest first without bodies, with paging", async () => {
      const { memory, write } = await setup();
      const a = await write("personal", "Dell", "The Dell XPS 8960 is tailnet node 8950.");
      await new Promise((r) => setTimeout(r, 15));
      const b = await write("personal", "Beelink", "The Beelink is the always-on hub.");
      const l = await memory.list(PERSONAL);
      expect(l.ok && l.value.map((r) => r.id)).toEqual([b.id, a.id]);
      expect(l.ok && l.value.every((r) => !("body" in r))).toBe(true);
      const page = await memory.list(PERSONAL, { limit: 1, offset: 1 });
      expect(page.ok && page.value.map((r) => r.id)).toEqual([a.id]);
    });

    it("searches with a snippet and the record's provenance", async () => {
      const { memory, write } = await setup();
      const dell = await write("personal", "The Dell is tailnet node 8950", "The Dell XPS 8960 is tailnet node 8950. It runs the local models.");
      await write("personal", "Beelink is the always-on hub", "The Beelink mini PC is the always-on hub.");
      const r = await memory.search(PERSONAL, { text: "tailnet node 8950" });
      expect(r.ok).toBe(true);
      const top = r.ok ? r.value[0] : undefined;
      expect(top?.record.id).toBe(dell.id);
      expect(top?.snippet).toContain("tailnet node 8950");
      expect(top?.record.provenance).toEqual(provenance("personal"));
    });

    it("real deletion: gone from read, list and search; the tombstone keeps no content", async () => {
      const { memory, write, bus } = await setup();
      const rec = await write("personal", "Beelink is the always-on hub", "The Beelink mini PC is the always-on hub.");
      const keep = await write("personal", "The Dell", "The Dell is woken by the Beelink hub.");
      const del = await memory.delete(PERSONAL, rec.id, OWNER);
      expect(del.ok).toBe(true);
      const tomb = del.ok ? del.value : undefined;
      expect(tomb?.deletion.state).toBe("deleted");
      expect(tomb?.deletion.pending).toEqual([]);
      expect(tomb?.deletion.requestedBy).toEqual(OWNER);
      expect(Object.keys(tomb ?? {}).sort()).toEqual(["deletion", "id", "namespace"]);
      expect(JSON.stringify(tomb)).not.toMatch(/Beelink|always-on|mini PC/);

      const read = await memory.read(PERSONAL, rec.id);
      expect(!read.ok && read.error.code).toBe("not-found");
      const list = await memory.list(PERSONAL);
      expect(list.ok && list.value.map((r) => r.id)).toEqual([keep.id]);
      for (const text of ["always-on hub", "mini PC", "Beelink"]) {
        const s = await memory.search(PERSONAL, { text });
        expect(s.ok && s.value.map((h) => h.record.id)).not.toContain(rec.id);
      }

      const ev = bus.events.filter((e) => e.type === "memory.deleted");
      expect(ev.at(-1)?.payload).toEqual({ recordId: rec.id, state: "deleted" });
      expect(JSON.stringify(ev)).not.toMatch(/Beelink|always-on/);

      const again = await memory.delete(PERSONAL, rec.id, OWNER);
      expect(again.ok && again.value.deletion.state).toBe("deleted");
      const unknown = await memory.delete(PERSONAL, "m-never-existed", OWNER);
      expect(!unknown.ok && unknown.error.code).toBe("not-found");
      const revive = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "back", provenance: provenance("personal") });
      expect(!revive.ok && revive.error.code).toBe("not-found");
    });

    it("every event it publishes passes the real event validator and carries ids only", async () => {
      const { memory, write, bus } = await setup();
      const rec = await write("personal", "Bank PIN", "My bank PIN is quokka-4921.");
      const changed = await memory.write(PERSONAL, { id: rec.id, namespace: "personal", body: "My bank PIN is wombat-4922.", provenance: provenance("personal") });
      expect(changed.ok).toBe(true);
      const del = await memory.delete(PERSONAL, rec.id, OWNER);
      expect(del.ok).toBe(true);
      expect(bus.rejected).toEqual([]);
      expect(bus.events.map((e) => e.type)).toEqual(expect.arrayContaining(["memory.written", "memory.deleted"]));
      for (const e of bus.events) {
        expect(Object.keys(e.payload).sort()).toEqual(e.type === "memory.deleted" ? ["recordId", "state"] : ["recordId"]);
      }
      // Markers are non-hex words: a random event id can contain any digits.
      expect(JSON.stringify(bus.events)).not.toMatch(/PIN|quokka|wombat|Bank/);
    });

    it("scan reports on the scope and health answers", async () => {
      const { memory, write } = await setup();
      await write("personal", "Dell", "The Dell XPS 8960 is tailnet node 8950.");
      const r = await memory.scan(PERSONAL);
      expect(r.ok && r.value.problems).toEqual([]);
      expect(r.ok && r.value.changed).toEqual([]);
      const h = await memory.health();
      expect(["healthy", "degraded"]).toContain(h.status);
    });
  });
}
