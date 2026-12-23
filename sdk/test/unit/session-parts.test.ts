// A session takes its journal and held log from the caller (the server keeps them in its database);
// without them it keeps them in files in its home, as gendo-agent does.
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryJournal } from "../../src/core/idempotency.js";
import type { HeldRecord, HeldStore } from "../../src/node/held-log.js";
import { payBatch, sessionFromParts } from "../../src/node/session.js";

const parts = (home: string) => ({ lucid: {} as never, vault: {} as never, unit: "u", home, q: {} as never, sign: async () => "" });
const entry = { intentId: "I", allowance: "u", tx: { hash: "h", inputs: [], ttlMs: 1 }, status: "pending" as const, at: "t" };
const rec: HeldRecord = { intentId: "I", tx: "aa".repeat(32), outputIndex: 0, payee: "addr_test1x", settlesAt: 1, state: "pending" };

function memoryHeld(): HeldStore {
  const m = new Map<string, HeldRecord>();
  return {
    add: (r) => void m.set(r.intentId, r),
    update: (id, p) => void (m.has(id) && m.set(id, { ...m.get(id)!, ...p })),
    all: () => [...m.values()],
    byIntent: (id) => m.get(id),
  };
}

describe("sessionFromParts", () => {
  it("uses the journal and held log it is given, and writes nothing to its home", () => {
    const home = mkdtempSync(join(tmpdir(), "gendo-parts-"));
    const journal = new MemoryJournal();
    const held = memoryHeld();
    const s = sessionFromParts({ ...parts(home), journal, held });
    s.journal.put(entry);
    s.held.add(rec);
    expect(s.journal).toBe(journal);
    expect(s.held).toBe(held);
    expect(held.byIntent("I")).toEqual(rec);
    expect(readdirSync(home)).toEqual([]);
  });

  it("keeps them in files in its home when none are given", () => {
    const home = mkdtempSync(join(tmpdir(), "gendo-parts-"));
    const s = sessionFromParts(parts(home));
    s.journal.put(entry);
    s.held.add(rec);
    expect(existsSync(join(home, "intents.jsonl")) && existsSync(join(home, "held.jsonl"))).toBe(true);
  });
});

describe("payBatch", () => {
  it("runs under the session's lock: it selects the agent's wallet, as a payment or a release does", async () => {
    const s = sessionFromParts({ ...parts(mkdtempSync(join(tmpdir(), "gendo-parts-"))), journal: new MemoryJournal(), held: memoryHeld() });
    let locked = 0;
    s.lock = (run) => (locked++, run());
    expect(await payBatch(s, { payments: [], intent_id: "B", purpose: "p" })).toMatchObject({ status: "blocked", code: "BATCH_SIZE" });
    expect(locked).toBe(1);
  });
});
