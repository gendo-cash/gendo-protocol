// The agent releases its own matured holds (each pays its own fee; the agent only posts collateral), through its
// in-process signer. It never releases a hold it didn't make, never before the chain's tip passes the
// hold, never retries one the owner cancelled, and never spends the collateral a payment is using.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptFromNative, type Emulator, type LucidEvolution, type UTxO } from "@lucid-evolution/lucid";
import { toPlutusAddress } from "../../src/core/address.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { heldToData, spendRedeemer } from "../../src/core/data.js";
import { buildCancel, buildRelease, heldOutputs, type HeldUtxo } from "../../src/core/hold.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import { findLogicRef, withLogic } from "../../src/core/logic.js";
import type { Vault } from "../../src/core/vault.js";
import { releaseMatured, sessionFromParts, walletPay, type AgentSession } from "../../src/node/session.js";
import { createSigner, policyFromAllowance } from "../../src/node/signer/core.js";
import { evaluateRelease, type ResolvedInput } from "../../src/node/signer/policy.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";
import { blindEvaluator } from "../yaci/attacker.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let unit: string;
let s: AgentSession;
let tipLag = 0; // ms the chain tip lags the emulator clock
const HOLD = 120_000n;

const resolve = async (refs: { txHash: string; outputIndex: number }[]): Promise<ResolvedInput[]> =>
  (await lucid.utxosByOutRef(refs)).map((u) => ({ ref: `${u.txHash}#${u.outputIndex}`, address: u.address, datum: u.datum ?? null, assets: u.assets }));
const releasePolicy = () => ({
  agentKeyHash: w.agent.pkh, vaultAddress: vault.address, allowanceUnit: unit, agentAddress: w.agent.address, network: "Custom" as const,
  slot: { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: lucid.slotToUnixTime(1) - lucid.slotToUnixTime(0) },
});
const pass = (ms: bigint) => {
  while (BigInt(emulator.now()) < ms) emulator.awaitBlock(1);
};
const atVault = async (h: { tx: string; outputIndex: number }) => (await lucid.utxosAt(vault.address)).some((u) => u.txHash === h.tx && u.outputIndex === h.outputIndex);
const feeFunds = async () => (await lucid.utxosAt(w.agent.address)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);
/** A held payment the agent sent itself (recorded), returned with its record. */
async function sendHeld(intentId: string, ada = 3) {
  const r = await walletPay(s, { to: w.stranger.address, amount_ada: ada, intent_id: intentId, purpose: "release" });
  expect(r, JSON.stringify(r)).toMatchObject({ status: "sent" });
  return s.held.byIntent(intentId)!;
}
const heldOf = async (r: { tx: string; outputIndex: number }) => heldOutputs(await lucid.utxosAt(vault.address), vault).find((h) => h.utxo.txHash === r.tx && h.utxo.outputIndex === r.outputIndex)!;

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 600_000n, apps: [], holdMs: HOLD });
  vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await signAndSubmit(lucid, emulator, await owner.fundTreasury(lucid, vault, { lovelace: 100n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 50n * ADA }],
    periodMs: 86_400_000n, windowStart: now - 3_600_000n, expiresAt: now + 30n * 86_400_000n, maxFee: 2n * ADA, fund: { lovelace: 60n * ADA },
  }, [w.a.pkh], { fromTreasury: await treasuryUtxos(lucid, vault) });
  unit = g.unit;
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
  // More ADA at the agent's own address than the world's 5 (its collateral), for the tests that spend it down.
  await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddress(w.agent.address, { lovelace: 10n * ADA }).pay.ToAddress(w.stranger.address, { lovelace: 30n * ADA }).complete(), [w.a]);
  const q: ChainQuery = { txExists: async () => true, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => emulator.now() - tipLag, txMetadata: async () => undefined };
  const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: lucid.slotToUnixTime(1) - lucid.slotToUnixTime(0) };
  const signer = createSigner({
    privateKey: w.agent.privateKey,
    policy: async () => policyFromAllowance({ datum: (await readAllowance(lucid, vault, unit)).datum, unit, vault, network: "Custom", slot }),
    resolveInputs: resolve,
    agentAddress: w.agent.address,
  });
  s = sessionFromParts({ lucid, vault, unit, home: mkdtempSync(join(tmpdir(), "gendo-release-")), q, sign: (cbor) => signer.sign(cbor) });
}, 120_000);

/** Like the blind evaluator (the scripts never run), with execution units a release really uses: its fee fits the hold's. */
const smallEvaluator: typeof blindEvaluator = {
  name: "small",
  async evaluate(args) {
    return (await blindEvaluator.evaluate(args)).map((r) => ({ ...r, ex_units: { mem: 300_000, steps: 100_000_000 } }));
  },
};

describe("the signer's release rule", () => {
  let honest: HeldUtxo;
  /**
   * A raw release, built blind (the scripts never run): the held UTxOs are spent and the agent's key UTxO is
   * collateral; `spendOwn` also spends it as an input; `pay` are the outputs; the leftover is the fee.
   */
  async function rawRelease(o: {
    held: UTxO[]; pay: { to: string; assets: Record<string, bigint>; script?: boolean }[]; spendOwn?: boolean;
    from?: number; noConfig?: boolean; collateral?: bigint;
    /** The shared logic's withdrawal: this tx's own vault by default, none, or naming another vault. */
    logic?: "none" | "other";
  }) {
    const own = (await lucid.utxosAt(w.agent.address)).filter((u) => Object.keys(u.assets).length === 1);
    lucid.selectWallet.fromAddress(w.agent.address, own);
    let b = lucid.newTx().collectFrom(o.held, spendRedeemer({ kind: "Release" })).attach.SpendingValidator(vault.script);
    if (o.logic !== "none") b = withLogic(b, o.logic === "other" ? { ...vault, hash: "ab".repeat(28) } : vault, "pay", await findLogicRef(lucid, "Custom", "pay"));
    if (!o.noConfig) b = b.readFrom([(await readConfig(lucid, vault)).utxo]);
    if (o.spendOwn) b = b.collectFrom([own[0]!]);
    for (const p of o.pay) b = p.script ? b.pay.ToAddressWithData(p.to, undefined, p.assets, scriptFromNative({ type: "sig", keyHash: w.c.pkh })) : b.pay.ToAddress(p.to, p.assets);
    b = b.validFrom(o.from ?? emulator.now()).validTo(emulator.now() + 600_000);
    return (await b.complete({ evaluator: smallEvaluator, coinSelection: false, presetWalletInputs: [own[0]!], includeLeftoverLovelaceAsFee: true, setCollateral: o.collateral ?? 1_125_000n })).toCBOR();
  }
  const judge = async (cbor: string) => {
    const { CML } = await import("@lucid-evolution/lucid");
    const body = CML.Transaction.from_cbor_hex(cbor).body();
    const list = (l: ReturnType<typeof body.inputs> | undefined) =>
      l ? [...Array(l.len()).keys()].map((i) => ({ txHash: l.get(i).transaction_id().to_hex(), outputIndex: Number(l.get(i).index()) })) : [];
    return evaluateRelease(releasePolicy(), cbor, await resolve([...list(body.inputs()), ...list(body.collateral_inputs()), ...list(body.reference_inputs())]));
  };
  const less = (h: HeldUtxo, by = 0n) => ({ lovelace: h.utxo.assets.lovelace! - h.datum.releaseFee - by });
  /** A stranger's deposit at the vault shaped like a held payment. */
  async function deposit(over: { agent?: string; allowance?: string }) {
    lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    // A release fee that covers a release attaching the script inline, as these raw ones do.
    const datum = heldToData({ payee: toPlutusAddress(w.stranger.address), releaseAfter: 0n, agent: over.agent ?? w.agent.pkh, allowance: over.allowance ?? unit.slice(56), intentHash: "1e".repeat(32), releaseFee: 900_000n });
    const tx = await lucid.newTx().pay.ToContract(vault.address, { kind: "inline", value: datum }, { lovelace: 3n * ADA }).complete();
    await signAndSubmit(lucid, emulator, tx, [w.stranger]);
    return heldOutputs(await lucid.utxosAt(vault.address), vault).find((h) => h.utxo.txHash === tx.toHash())!;
  }

  beforeAll(async () => {
    honest = await heldOf(await sendHeld("SIG-1"));
    pass(honest.datum.releaseAfter);
  });

  it("accepts the honest release: the hold is the only input and pays its own fee", async () => {
    lucid.selectWallet.fromAddress(w.agent.address, await lucid.utxosAt(w.agent.address));
    const tx = await buildRelease(lucid, vault, await readConfig(lucid, vault), honest, { tipMs: emulator.now(), now: emulator.now() });
    expect(tx.toTransaction().body().inputs().len()).toBe(1);
    expect(tx.toTransaction().body().fee()).toBe(honest.datum.releaseFee);
    expect(await judge(tx.toCBOR())).toMatchObject({ ok: true });
  });

  it("a signer that can't read the chain (the socket daemon) refuses every release", async () => {
    lucid.selectWallet.fromAddress(w.agent.address, await lucid.utxosAt(w.agent.address));
    const tx = await buildRelease(lucid, vault, await readConfig(lucid, vault), honest, { tipMs: emulator.now(), now: emulator.now() });
    const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: 1000 };
    const daemon = createSigner({ privateKey: w.agent.privateKey, policy: policyFromAllowance({ datum: (await readAllowance(lucid, vault, unit)).datum, unit, vault, network: "Custom", slot }) });
    await expect(daemon.sign(tx.toCBOR())).rejects.toThrow(/doesn't sign releases/);
  });

  it("refuses another agent's hold and another allowance's", async () => {
    for (const d of [await deposit({ agent: w.stranger.pkh }), await deposit({ allowance: "00".repeat(28) })])
      expect(await judge(await rawRelease({ held: [d.utxo], pay: [{ to: w.stranger.address, assets: less(d) }] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't this agent's/) });
  });

  it("refuses a release without the shared logic's withdrawal (its script would fail, collateral forfeit)", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest) }], logic: "none" }))).toMatchObject({ ok: false, reason: expect.stringMatching(/withdrawals/) }));

  it("refuses a release whose logic withdrawal names another vault", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest) }], logic: "other" }))).toMatchObject({ ok: false, reason: expect.stringMatching(/names another vault/) }));

  it("a release from a v3 vault carries no logic withdrawal, and one that does is refused", async () => {
    const legacy = async (cbor: string) => {
      const { CML } = await import("@lucid-evolution/lucid");
      const body = CML.Transaction.from_cbor_hex(cbor).body();
      const list = (l: ReturnType<typeof body.inputs> | undefined) => (l ? [...Array(l.len()).keys()].map((i) => ({ txHash: l.get(i).transaction_id().to_hex(), outputIndex: Number(l.get(i).index()) })) : []);
      return evaluateRelease({ ...releasePolicy(), legacy: true }, cbor, await resolve([...list(body.inputs()), ...list(body.collateral_inputs()), ...list(body.reference_inputs())]));
    };
    const pay = [{ to: w.stranger.address, assets: less(honest) }];
    expect(await legacy(await rawRelease({ held: [honest.utxo], pay, logic: "none", collateral: 1_100_000n }))).toMatchObject({ ok: true });
    expect(await legacy(await rawRelease({ held: [honest.utxo], pay, collateral: 1_100_000n }))).toMatchObject({ ok: false, reason: expect.stringMatching(/withdrawals/) });
  });

  it("refuses a payee output short by 1 lovelace", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest, 1n) }] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/owed exactly/) }));

  it("refuses spending the agent's own ADA (the payee paid in full, the agent topping up the fee)", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: honest.utxo.assets }], spendOwn: true }))).toMatchObject({ ok: false, reason: expect.stringMatching(/spends only held payments/) }));

  it("refuses an output to anyone but the payee", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest, 1_000_000n) }, { to: w.c.address, assets: { lovelace: 1_000_000n } }] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/one output/) }));

  it("refuses a release that would fail on chain (its collateral would be forfeit): the hold not over yet", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest) }], from: Number(honest.datum.releaseAfter) - 60_000 }))).toMatchObject({ ok: false, reason: expect.stringMatching(/before the hold ends/) }));

  it("refuses a release that would fail on chain: no vault config to read", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest) }], noConfig: true }))).toMatchObject({ ok: false, reason: expect.stringMatching(/config/) }));

  it("refuses a release that would fail on chain: a reference script on the payee's output", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest), script: true }] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/owed exactly|reference script/) }));

  it("refuses more collateral than the release needs", async () =>
    expect(await judge(await rawRelease({ held: [honest.utxo], pay: [{ to: w.stranger.address, assets: less(honest) }], collateral: 3_000_000n }))).toMatchObject({ ok: false, reason: expect.stringMatching(/collateral/) }));

  it("refuses a second vault input", async () => {
    const t = (await treasuryUtxos(lucid, vault))[0]!;
    expect(await judge(await rawRelease({ held: [honest.utxo, t], pay: [{ to: w.stranger.address, assets: less(honest) }] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/not a held payment/) });
  });
});

describe("releaseMatured", () => {
  it("releases_own_matured_hold: the payee gets the value less its release fee; the agent's own ADA is untouched", async () => {
    const r = s.held.byIntent("SIG-1")!; // matured in the block above
    const held = await heldOf(r);
    const before = await feeFunds();
    const out = await releaseMatured(s);
    expect(out.released).toEqual(["SIG-1"]);
    expect(await atVault(r)).toBe(false);
    expect(s.held.byIntent("SIG-1")).toMatchObject({ state: "settled" });
    expect((await lucid.utxosAt(w.stranger.address)).some((u) => u.assets.lovelace === held.utxo.assets.lovelace! - held.datum.releaseFee && Object.keys(u.assets).length === 1)).toBe(true);
    expect(await feeFunds()).toBe(before);
  });

  it("release_waits_for_tip: nothing is released before the chain's tip passes the hold", async () => {
    const r = await sendHeld("TIP-1");
    pass(BigInt(r.settlesAt));
    tipLag = 600_000;
    try {
      const out = await releaseMatured(s);
      expect(out.released).toEqual([]);
      expect(out.skipped).toContainEqual({ intentId: "TIP-1", why: "not_yet" });
      expect(await atVault(r)).toBe(true);
    } finally {
      tipLag = 0;
    }
    expect((await releaseMatured(s)).released).toEqual(["TIP-1"]);
  });

  it("forged_hold_is_not_released: a stranger's deposit naming this agent stays where it is", async () => {
    lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    const datum = heldToData({ payee: toPlutusAddress(w.stranger.address), releaseAfter: 0n, agent: w.agent.pkh, allowance: unit.slice(56), intentHash: "1e".repeat(32), releaseFee: 500_000n });
    const tx = await lucid.newTx().pay.ToContract(vault.address, { kind: "inline", value: datum }, { lovelace: 2n * ADA }).complete();
    await signAndSubmit(lucid, emulator, tx, [w.stranger]);
    const before = await feeFunds();
    const out = await releaseMatured(s);
    expect(out.released).toEqual([]);
    expect(await atVault({ tx: tx.toHash(), outputIndex: 0 })).toBe(true);
    expect(await feeFunds()).toBe(before);
  });

  it("cancelled_hold_is_not_retried: the owner's Undo ends it; it's never tried again", async () => {
    const r = await sendHeld("CAN-1");
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await signAndSubmit(lucid, emulator, await buildCancel(lucid, vault, await readConfig(lucid, vault), await heldOf(r), w.a.pkh, { now: emulator.now() }), [w.a]);
    pass(BigInt(r.settlesAt));
    // Without consumed_by_tx or an indexer, the spender is unknown: it's left alone, never retried.
    const first = await releaseMatured(s);
    expect(first.released).toEqual([]);
    expect(first.skipped).toContainEqual({ intentId: "CAN-1", why: "gone" });
    const again = await releaseMatured(s);
    expect(again.skipped.filter((x) => x.intentId === "CAN-1" && x.why !== "gone")).toEqual([]);
  });

  it("pay_and_release_serialize: a payment and a release started together both land", async () => {
    const r = await sendHeld("SER-1");
    pass(BigInt(r.settlesAt));
    const [rel, paid] = await Promise.all([releaseMatured(s), walletPay(s, { to: w.payee.address, amount_ada: 1, intent_id: "SER-2", purpose: "together" })]);
    expect(rel.released).toEqual(["SER-1"]);
    expect(paid).toMatchObject({ status: "sent" });
  });

  it("release_needs_only_collateral: under 2.2 ADA of collateral nothing is tried, and nothing breaks", async () => {
    const r = await sendHeld("LOW-1");
    pass(BigInt(r.settlesAt));
    // The agent's own ADA drops to 2 ADA: not enough to post 1.1 ADA collateral with a return.
    lucid.selectWallet.fromPrivateKey(w.agent.privateKey);
    const send = (await feeFunds()) - 2_000_000n - 300_000n;
    await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddress(w.stranger.address, { lovelace: send }).complete(), [w.agent]);
    const out = await releaseMatured(s);
    expect(out.released).toEqual([]);
    expect(out.skipped).toContainEqual({ intentId: "LOW-1", why: "no_collateral" });
    expect(await atVault(r)).toBe(true);
  });
});
