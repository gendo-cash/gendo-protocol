// The agent's batch payment (what the MCP pay_batch tool calls), on a real emulator vault.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { MAX_BATCH, payBatch, sessionFromParts, type AgentSession } from "../../src/node/session.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";

const HOUR = 3_600_000n;
let w: Awaited<ReturnType<typeof emulatorWorld>>;
let s: AgentSession;
let unit: string;

/** Lovelace in the newest UTxO at an address: what the last payment to it left there. */
const received = async (lucid: LucidEvolution, address: string) => (await lucid.utxosAt(address)).map((u) => u.assets.lovelace ?? 0n);

beforeAll(async () => {
  w = await emulatorWorld();
  const { lucid, emulator } = w;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh, w.c.pkh], threshold: 2n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 120_000n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, created.vault, await readConfig(lucid, created.vault), {
    agent: w.agent.pkh, destinations: [w.payee.address, w.payee2.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 20n * ADA }],
    periodMs: 86_400_000n, windowStart: now - HOUR, expiresAt: now + 30n * 86_400_000n, maxFee: 1_500_000n, fund: { lovelace: 60n * ADA }, apps: [],
  }, [w.a.pkh, w.b.pkh]);
  await signAndSubmit(lucid, emulator, g.tx, [w.a, w.b]);
  unit = g.unit;
  // A spend's validity starts a minute before now: let the young chain get that old first.
  emulator.awaitBlock(10);
  // The emulator has no indexer: "can't tell" for history, the emulator's clock for the tip.
  const q: ChainQuery = { txExists: async () => false, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => emulator.now(), txMetadata: async () => undefined };
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  s = sessionFromParts({ lucid, vault: created.vault, unit, home: mkdtempSync(join(tmpdir(), "gendo-batch-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey) });
});

describe("pay_batch (emulator)", () => {
  it("pays two approved payees in one transaction, for one fee", async () => {
    const before = (await readAllowance(w.lucid, s.vault, unit)).datum.spent[0]!;
    const r = await payBatch(s, { payments: [{ to: w.payee.address, amount_ada: 3, ref: "INV-1" }, { to: w.payee2.address, amount_ada: 4, ref: "INV-2" }], intent_id: "RUN-1", purpose: "vendor run" });
    expect(r).toMatchObject({ status: "paid", tx: expect.stringMatching(/^[0-9a-f]{64}$/), payments: 2 });
    w.emulator.awaitBlock(1);
    expect(await received(w.lucid, w.payee.address)).toContain(3n * ADA);
    expect(await received(w.lucid, w.payee2.address)).toContain(4n * ADA);
    // Both payments and the one fee count against the period, once.
    const fee = BigInt(Math.round((r as { fee_ada: number }).fee_ada * 1e6));
    expect((await readAllowance(w.lucid, s.vault, unit)).datum.spent[0]! - before).toBe(7n * ADA + fee);
  });

  it("the same intent_id again pays nothing", async () => {
    const r = await payBatch(s, { payments: [{ to: w.payee.address, amount_ada: 3, ref: "INV-1" }, { to: w.payee2.address, amount_ada: 4, ref: "INV-2" }], intent_id: "RUN-1", purpose: "vendor run" });
    expect(r).toMatchObject({ status: "already_paid" });
  });

  it("a total over the per-payment limit is blocked, though each payment fits, with a batch's next step", async () => {
    const r = await payBatch(s, { payments: [{ to: w.payee.address, amount_ada: 12 }, { to: w.payee2.address, amount_ada: 12 }], intent_id: "RUN-2", purpose: "x" });
    expect(r).toMatchObject({ status: "blocked", code: "TX_CAP", next_step: expect.stringMatching(/fewer of these per batch/) });
  });

  it("a batch pays trusted payees only: anyone new is paid on their own, through a hold", async () => {
    const r = await payBatch(s, { payments: [{ to: w.payee.address, amount_ada: 1 }, { to: w.stranger.address, amount_ada: 1 }], intent_id: "RUN-3", purpose: "x" });
    expect(r).toMatchObject({ status: "blocked", code: "BATCH_NEW_PAYEE", next_step: expect.stringMatching(/with pay, one at a time/) });
  });

  it(`more than ${MAX_BATCH} payments, or none, is refused before anything is built`, async () => {
    const many = Array.from({ length: MAX_BATCH + 1 }, () => ({ to: w.payee.address, amount_ada: 1 }));
    expect(await payBatch(s, { payments: many, intent_id: "RUN-4", purpose: "x" })).toMatchObject({ status: "blocked", code: "BATCH_SIZE" });
    expect(await payBatch(s, { payments: [], intent_id: "RUN-5", purpose: "x" })).toMatchObject({ status: "blocked", code: "BATCH_SIZE" });
  });

  it("the same invoice twice in one batch is refused", async () => {
    const r = await payBatch(s, { payments: [{ to: w.payee.address, amount_ada: 1, ref: "INV-9" }, { to: w.payee2.address, amount_ada: 1, ref: "INV-9" }], intent_id: "RUN-6", purpose: "x" });
    expect(r).toMatchObject({ status: "blocked", code: "BATCH_DUPLICATE", reason: expect.stringMatching(/INV-9/) });
  });
});
