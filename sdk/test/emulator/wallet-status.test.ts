// payment_status: the agent's own record of each held payment, checked against the chain. A tiny
// indexer double records every tx the test submits, so both lookups run: Blockfrost's consumed_by_tx
// (preprod) and the scan of the payee's and the vault's recent transactions (devnet indexers).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Emulator, LucidEvolution, TxSignBuilder } from "@lucid-evolution/lucid";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { buildCancel, buildRelease, heldOutputs } from "../../src/core/hold.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import type { Vault } from "../../src/core/vault.js";
import { pay, paymentStatus, sessionFromParts, type AgentSession } from "../../src/node/session.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit, type Party } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let unit: string;
let s: AgentSession;
const HOLD = 120_000n;

// The indexer double: hash → inputs and outputs, and which tx spent each output.
const txs = new Map<string, { inputs: { tx_hash: string; output_index: number }[]; outputs: { address: string; output_index: number }[] }>();
const spentBy = new Map<string, string>();
let exposeSpender = false; // true: behave like Blockfrost (consumed_by_tx); false: like a devnet indexer
async function submit(tx: TxSignBuilder, parties: Party[]) {
  const body = tx.toTransaction().body();
  const hash = tx.toHash();
  const inputs = [...Array(body.inputs().len()).keys()].map((i) => ({ tx_hash: body.inputs().get(i).transaction_id().to_hex(), output_index: Number(body.inputs().get(i).index()) }));
  const outputs = [...Array(body.outputs().len()).keys()].map((i) => ({ address: body.outputs().get(i).address().to_bech32(), output_index: i }));
  txs.set(hash, { inputs, outputs });
  for (const i of inputs) spentBy.set(`${i.tx_hash}#${i.output_index}`, hash);
  await signAndSubmit(lucid, emulator, tx, parties);
}
const q: ChainQuery = {
  txExists: async (h) => txs.has(h),
  spenderOf: async (h, i) => (exposeSpender ? spentBy.get(`${h}#${i}`) ?? null : undefined),
  txInputs: async () => undefined,
  tipMs: async () => emulator.now(),
  txMetadata: async () => undefined,
  async getJson(path) {
    const t = /^\/txs\/([0-9a-f]{64})\/utxos$/.exec(path);
    if (t) return txs.get(t[1]!);
    const a = /^\/addresses\/([^/?]+)\/transactions/.exec(path);
    if (a) return [...txs].filter(([, x]) => x.outputs.some((o) => o.address === a[1])).reverse().map(([tx_hash]) => ({ tx_hash }));
    return undefined;
  },
};

/** An agent payment to the stranger that lands held, recorded the way walletPay records it. */
async function heldPayment(intentId: string) {
  const collateral = await collateralOf(lucid, w.agent);
  lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
  const built = await buildAgentSpend({ lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit), now: emulator.now(),
    payments: [{ to: w.stranger.address, assets: { lovelace: 3n * ADA } }], intentId, purpose: "status" });
  await submit(built.tx, [w.agent]);
  const h = built.held[0]!;
  s.held.add({ intentId, tx: built.tx.toHash(), outputIndex: h.outputIndex, payee: h.payee, settlesAt: Number(h.releaseAfter), state: "pending" });
  return heldOutputs(await lucid.utxosAt(vault.address), vault).find((x) => x.utxo.txHash === built.tx.toHash())!;
}

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 3_600_000n, apps: [], holdMs: HOLD });
  vault = created.vault;
  await submit(created.tx, [w.a]);
  await submit(await owner.fundTreasury(lucid, vault, { lovelace: 100n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 50n * ADA }],
    periodMs: 86_400_000n, windowStart: now - 3_600_000n, expiresAt: now + 30n * 86_400_000n, maxFee: 2n * ADA, fund: { lovelace: 60n * ADA },
  }, [w.a.pkh], { fromTreasury: await treasuryUtxos(lucid, vault) });
  unit = g.unit;
  await submit(g.tx, [w.a]);
  s = sessionFromParts({ lucid, vault, unit, home: mkdtempSync(join(tmpdir(), "gendo-status-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey) });
}, 120_000);

const pass = (ms: bigint) => {
  while (BigInt(emulator.now()) < ms) emulator.awaitBlock(1);
};

describe("payment_status", () => {
  it("status_pending_then_settled: pending during the hold, settled once released (found by scanning)", async () => {
    exposeSpender = false;
    const h = await heldPayment("ST-1");
    expect(await paymentStatus(s, "ST-1")).toEqual({ status: "pending", settles_at: new Date(Number(h.datum.releaseAfter)).toISOString() });
    pass(h.datum.releaseAfter);
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    await submit(await buildRelease(lucid, vault, await readConfig(lucid, vault), h, { tipMs: emulator.now(), now: emulator.now() }), [w.c]);
    expect(await paymentStatus(s, "ST-1")).toEqual({ status: "settled" });
    expect(s.held.byIntent("ST-1")?.state).toBe("settled");
  });

  it("status_cancelled: the owner's Undo shows as cancelled (found through consumed_by_tx)", async () => {
    exposeSpender = true;
    const h = await heldPayment("ST-2");
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await submit(await buildCancel(lucid, vault, await readConfig(lucid, vault), h, w.a.pkh, { now: emulator.now() }), [w.a]);
    expect(await paymentStatus(s, "ST-2")).toMatchObject({ status: "cancelled" });
  });

  it("trusted_payment_is_settled: a payment straight to a trusted payee is settled once it lands", async () => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    const r = await pay(s, { to: w.payee.address, amount_ada: 2, intent_id: "ST-3", purpose: "trusted" });
    expect(r).toMatchObject({ status: "paid" });
    txs.set((r as { tx: string }).tx, { inputs: [], outputs: [] });
    expect(await paymentStatus(s, "ST-3")).toEqual({ status: "settled" });
  });

  it("lost_record_is_rebuilt: a held payment with no record is found from its tx, never reported settled", async () => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    // pay() records nothing (only walletPay does): the record is "lost".
    const r = await pay(s, { to: w.stranger.address, amount_ada: 3, intent_id: "ST-4", purpose: "lost" });
    expect(r).toMatchObject({ status: "paid" });
    expect(s.held.byIntent("ST-4")).toBeUndefined();
    const st = await paymentStatus(s, "ST-4");
    expect(st).toMatchObject({ status: "pending" });
    expect(s.held.byIntent("ST-4")).toMatchObject({ tx: (r as { tx: string }).tx, payee: w.stranger.address, state: "pending" });
  });

  it("forged_hold_has_no_status: a stranger's deposit naming this agent is never one of its payments", async () => {
    lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    const before = s.held.all().length;
    expect(await paymentStatus(s, "FORGED")).toEqual({ status: "unknown" });
    expect(s.held.all()).toHaveLength(before);
  });
});
