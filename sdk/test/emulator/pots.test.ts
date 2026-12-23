// Mission pots on the emulator: the adapters' receiver rule through the real builders, Absorb through the
// real scripts, a full buy and sell back through pots. Fills are simulated (a key tx writing the receiver's
// output); Minswap's own validators check the refund shape in minswap-compat.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CML, scriptFromNative, type UTxO } from "@lucid-evolution/lucid";
import { buildAgentTrade, ORDER_DEPOSIT } from "../../src/core/apps/minswap/trade.js";
import { orderDatumFromData } from "../../src/core/apps/minswap/data.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { allowanceToData, potDatumHash, potToData, spendRedeemer } from "../../src/core/data.js";
import { explainTx } from "../../src/core/explain.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import { withLogic } from "../../src/core/logic.js";
import * as owner from "../../src/core/owner.js";
import { buildAbsorb, potsOf } from "../../src/core/pots.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { evaluateAbsorb, isAbsorbTx, type ResolvedInput } from "../../src/node/signer/policy.js";
import { createSigner, policyFromAllowance } from "../../src/node/signer/core.js";
import type { SignerState } from "../../src/node/signer/state.js";
import { blindEvaluator } from "../yaci/attacker.js";
import { sessionFromParts, absorbOwn, type AgentSession } from "../../src/node/session.js";
import { ADA, signAndSubmit } from "../helpers.js";
import { DEVNET, tradeWorld } from "../trade-world.js";

const TEST = DEVNET.deployment.lpPolicy + "54455354";
const OPEN = scriptFromNative({ type: "all", scripts: [] });
const LP = "860aadb43b75501995d896a52ce915b99d11cdce436b51ec079697ddd3841c8f";
const SETTINGS = { pools: [LP], maxSlippageBps: 300n, maxBatcherFee: 2_000_000n, maxOrderTtlMs: 3_600_000n, maxCancelTip: 500_000n };
const CAPS = [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 20n * ADA }, { policy: DEVNET.deployment.lpPolicy, name: "54455354", windowCap: 10n ** 12n, txCap: 10n ** 12n }];

let w: Awaited<ReturnType<typeof tradeWorld>>;
const name = () => w.unit.slice(56);

/** A batcher's output: the receiver's pot. `hash`: as Minswap writes it. */
async function fill(assets: Record<string, bigint>, hash: boolean, allowanceName = name()) {
  w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const qty = assets[TEST];
  let b = w.lucid.newTx().pay.ToContract(w.vault.address, { kind: hash ? "asHash" : "inline", value: potToData(allowanceName) }, assets);
  // The devnet token's policy is open: the "batcher" mints what it pays out, so a world need not hold any.
  if (qty) b = b.mintAssets({ [TEST]: qty }).attach.MintingPolicy(OPEN);
  return signAndSubmit(w.lucid, w.emulator, await b.complete(), [w.a]);
}

/** The agent's key UTxOs as the wallet, like the releaser. */
const asAgent = async () => {
  const mine = (await w.lucid.utxosAt(w.agent.address)).filter((u) => Object.keys(u.assets).length === 1);
  w.lucid.selectWallet.fromAddress(w.agent.address, mine);
  return mine;
};

const potsNow = async () => potsOf(await w.lucid.utxosAt(w.vault.address), w.vault, name());

beforeAll(async () => {
  w = await tradeWorld(SETTINGS, [], { caps: CAPS, reinvest: true });
  vi.spyOn(Date, "now").mockImplementation(() => w.emulator.now());
});

describe("reinvest orders and pots (emulator)", () => {
  it("a reinvesting budget's order names its pot in both receivers", async () => {
    const built = await buildAgentTrade({ ...(await w.agentCtx()), pool: LP, amountIn: 5n * ADA, aToB: true, intentId: "reinvest-1", purpose: "t" });
    expect(built.order.potHash).toBe(potDatumHash(name()));
    await signAndSubmit(w.lucid, w.emulator, built.tx, [w.agent]);
    const order = (await w.lucid.utxosAt(DEVNET.orderAddress)).find((u) => u.datum && orderDatumFromData(u.datum)?.potHash === built.order.potHash);
    expect(order).toBeDefined();
  });

  it("the chain refuses an order whose receiver isn't the budget's pot", async () => {
    const ctx = await w.agentCtx();
    await expect(buildAgentTrade({ ...ctx, pool: LP, amountIn: 5n * ADA, aToB: true, intentId: "reinvest-2", purpose: "t", skipPreflight: true, tamper: (o) => { const { potHash: _gone, ...plain } = o; void _gone; return plain; } })).rejects.toThrow(/failed script execution|refused/i);
  });

  it("the preflight refuses the same order in plain words", async () => {
    await expect(buildAgentTrade({ ...(await w.agentCtx()), pool: LP, amountIn: 5n * ADA, aToB: true, intentId: "reinvest-3", purpose: "t", tamper: (o) => { const { potHash: _gone, ...plain } = o; void _gone; return plain; } })).rejects.toThrow(/proceeds/);
  });

  it("a hash pot and an inline pot are absorbed: value exact, spent untouched, nobody's signature but the fee payer's", async () => {
    const before = await readAllowance(w.lucid, w.vault, w.unit);
    await fill({ lovelace: 3n * ADA, [TEST]: 40n }, true);
    await fill({ lovelace: 2n * ADA, [TEST]: 2n }, false);
    expect((await potsNow()).length).toBe(2);
    await asAgent();
    const tx = await buildAbsorb(w.lucid, w.vault, await readConfig(w.lucid, w.vault), before, await potsNow());
    await signAndSubmit(w.lucid, w.emulator, tx, [w.agent]);
    const after = await readAllowance(w.lucid, w.vault, w.unit);
    expect(after.utxo.assets.lovelace).toBe(before.utxo.assets.lovelace! + 5n * ADA);
    expect(after.utxo.assets[TEST]).toBe(42n);
    expect(after.datum).toEqual(before.datum);
    expect(await potsNow()).toEqual([]);
  });

  it("a full buy, then a sell back to ADA, through pots", async () => {
    await fill({ lovelace: 2n * ADA, [TEST]: 1_000_000n }, true); // the buy's proceeds
    await asAgent();
    await signAndSubmit(w.lucid, w.emulator, await buildAbsorb(w.lucid, w.vault, await readConfig(w.lucid, w.vault), await readAllowance(w.lucid, w.vault, w.unit), await potsNow()), [w.agent]);
    const before = await readAllowance(w.lucid, w.vault, w.unit);
    const sell = await buildAgentTrade({ ...(await w.agentCtx()), pool: LP, amountIn: 500_000n, aToB: false, intentId: "sell-1", purpose: "t" });
    await signAndSubmit(w.lucid, w.emulator, sell.tx, [w.agent]);
    const after = await readAllowance(w.lucid, w.vault, w.unit);
    expect(before.utxo.assets[TEST]! - after.utxo.assets[TEST]!).toBe(500_000n);
    // Selling a token counts against the token's own caps.
    expect(after.datum.spent[1]).toBe(500_000n);
    // The sell's proceeds come back as a pot too.
    expect(sell.order.potHash).toBe(potDatumHash(name()));
    expect(sell.orderValue[TEST]).toBe(500_000n);
    expect(sell.orderValue.lovelace).toBe(sell.order.maxBatcherFee + ORDER_DEPOSIT + sell.order.tip);
  });

  it("explains an absorb to a reader", async () => {
    await fill({ lovelace: 2n * ADA }, false);
    await asAgent();
    const al = await readAllowance(w.lucid, w.vault, w.unit);
    const pots = await potsNow();
    const tx = await buildAbsorb(w.lucid, w.vault, await readConfig(w.lucid, w.vault), al, pots);
    const e = explainTx(tx.toCBOR(), w.vault, [al.utxo, ...pots]);
    const c = e.changes.find((x) => x.kind === "absorb");
    expect(c).toMatchObject({ kind: "absorb", unit: w.unit, pots: 1, added: { lovelace: 2n * ADA } });
    expect(e.leavesVault).toEqual({});
    await signAndSubmit(w.lucid, w.emulator, tx, [w.agent]);
  });

  it("treasury doesn't count a pot", async () => {
    await fill({ lovelace: 3n * ADA }, false);
    const t = await treasuryUtxos(w.lucid, w.vault);
    expect(t.filter((u) => u.datum)).toEqual([]);
    await asAgent();
    await signAndSubmit(w.lucid, w.emulator, await buildAbsorb(w.lucid, w.vault, await readConfig(w.lucid, w.vault), await readAllowance(w.lucid, w.vault, w.unit), await potsNow()), [w.agent]);
  });
});

describe("what absorb refuses (emulator)", () => {
  let other: Awaited<ReturnType<typeof tradeWorld>>;
  beforeAll(async () => {
    other = await tradeWorld(SETTINGS, [], { reinvest: false }); // reinvest off
  });

  it("a budget that doesn't reinvest: the builder and the chain", async () => {
    const save = w;
    w = other;
    try {
      await fill({ lovelace: 2n * ADA }, false);
      await asAgent();
      const cfg = await readConfig(w.lucid, w.vault);
      const al = await readAllowance(w.lucid, w.vault, w.unit);
      await expect(buildAbsorb(w.lucid, w.vault, cfg, al, await potsNow())).rejects.toThrow(/doesn't reinvest/);
      await expect(raw(cfg, al, await potsNow(), w.unit)).rejects.toThrow(/failed script execution/);
    } finally {
      w = save;
    }
  });

  /** The Absorb tx with none of the builder's own checks. */
  function raw(cfg: Awaited<ReturnType<typeof readConfig>>, al: Awaited<ReturnType<typeof readAllowance>>, pots: UTxO[], _unit: string) {
    const b = w.lucid
      .newTx()
      .collectFrom([al.utxo, ...pots], spendRedeemer({ kind: "Absorb" }))
      .readFrom([cfg.utxo])
      .attach.SpendingValidator(w.vault.script)
      .pay.ToContract(w.vault.address, { kind: "inline", value: al.utxo.datum! }, sumOf([al.utxo, ...pots]));
    return withLogic(b, w.vault, "trade").complete({ setCollateral: 1_500_000n });
  }
  const sumOf = (us: UTxO[]) => {
    const t: Record<string, bigint> = {};
    for (const u of us) for (const [k, q] of Object.entries(u.assets)) t[k] = (t[k] ?? 0n) + q;
    return t;
  };

  it("a pot naming another budget: the chain refuses", async () => {
    await fill({ lovelace: 2n * ADA }, false, "ab".repeat(28));
    await asAgent();
    const all = potsOf(await w.lucid.utxosAt(w.vault.address), w.vault, "ab".repeat(28));
    expect(all.length).toBe(1);
    await expect(raw(await readConfig(w.lucid, w.vault), await readAllowance(w.lucid, w.vault, w.unit), all, w.unit)).rejects.toThrow(/failed script execution/);
  });

  it("a forged pot with a token this budget doesn't list: the builder and the chain", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const junk = Object.keys((await w.lucid.utxosAt(w.a.address)).flatMap((u) => Object.keys(u.assets)).reduce<Record<string, true>>((m, k) => ({ ...m, [k]: true }), {})).find((k) => k !== "lovelace" && k !== TEST);
    if (!junk) return; // the world holds no third token: covered on chain by pot.test.ak
    await fill({ lovelace: 2n * ADA, [junk]: 1n }, false);
    await asAgent();
    const cfg = await readConfig(w.lucid, w.vault);
    const al = await readAllowance(w.lucid, w.vault, w.unit);
    await expect(buildAbsorb(w.lucid, w.vault, cfg, al, await potsNow())).rejects.toThrow(/no limit/);
    await expect(raw(cfg, al, await potsNow(), w.unit)).rejects.toThrow(/failed script execution/);
    // The owners sweep it.
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const sweep = await owner.sweepPots(w.lucid, w.vault, cfg, (await potsNow()).map((utxo) => ({ utxo, allowance: al.unit.slice(56) })), [w.a.pkh, w.b.pkh]);
    await signAndSubmit(w.lucid, w.emulator, sweep, [w.a, w.b]);
    expect(await potsNow()).toEqual([]);
  });

  it("owners sweep a pot with a datum hash, at their threshold", async () => {
    await fill({ lovelace: 3n * ADA }, true);
    const cfg = await readConfig(w.lucid, w.vault);
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const before = (await treasuryUtxos(w.lucid, w.vault)).reduce((n, u) => n + u.assets.lovelace!, 0n);
    const tx = await owner.sweepPots(w.lucid, w.vault, cfg, (await potsNow()).map((utxo) => ({ utxo, allowance: name() })), [w.a.pkh, w.b.pkh]);
    await signAndSubmit(w.lucid, w.emulator, tx, [w.a, w.b]);
    const after = (await treasuryUtxos(w.lucid, w.vault)).reduce((n, u) => n + u.assets.lovelace!, 0n);
    expect(after - before).toBe(3n * ADA);
    expect(await potsNow()).toEqual([]);
  });
});

describe("the signer's rules for an absorb (emulator)", () => {
  async function built() {
    await fill({ lovelace: 2n * ADA, [TEST]: 5n }, false);
    await asAgent();
    const al = await readAllowance(w.lucid, w.vault, w.unit);
    const cfg = await readConfig(w.lucid, w.vault);
    const pots = await potsNow();
    const tx = await buildAbsorb(w.lucid, w.vault, cfg, al, pots);
    const cbor = tx.toCBOR();
    const body = CML.Transaction.from_cbor_hex(cbor).body();
    const refsOf = (l?: CML.TransactionInputList) => [...Array(l?.len() ?? 0).keys()].map((i) => ({ txHash: l!.get(i).transaction_id().to_hex(), outputIndex: Number(l!.get(i).index()) }));
    const all = await w.lucid.utxosByOutRef([...refsOf(body.inputs()), ...refsOf(body.collateral_inputs()), ...refsOf(body.reference_inputs())]);
    return { cbor, inputs: all.map(resolved), al };
  }
  const resolved = (u: UTxO): ResolvedInput => ({ ref: `${u.txHash}#${u.outputIndex}`, address: u.address, datum: u.datum ?? null, assets: u.assets, ...(u.datumHash ? { datumHash: u.datumHash } : {}) });
  const policy = (allowanceUnit = w.unit) => ({ agentKeyHash: w.agent.pkh, vaultAddress: w.vault.address, allowanceUnit, agentAddress: w.agent.address, network: "Custom" as const, slot: { zeroTime: w.lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: 1000 } });

  it("signs an honest absorb", async () => {
    const { cbor, inputs } = await built();
    expect(isAbsorbTx(cbor)).toBe(true);
    expect(evaluateAbsorb(policy(), cbor, inputs)).toEqual({ ok: true, out: {} });
  });

  it("refuses an absorb of another budget", async () => {
    const { cbor, inputs } = await built();
    expect(evaluateAbsorb(policy(w.vault.hash + "ab".repeat(28)), cbor, inputs)).toMatchObject({ ok: false });
  });

  it("refuses when an input can't be read from the chain", async () => {
    const { cbor } = await built();
    expect(evaluateAbsorb(policy(), cbor, [])).toMatchObject({ ok: false, reason: expect.stringMatching(/couldn't be read/) });
  });

  /** An absorb with the builder's checks and the evaluator out of the way (the signer must judge it on its own). */
  async function rawAbsorb(over: { datum?: string; setCollateral?: bigint } = {}) {
    await fill({ lovelace: 2n * ADA }, false);
    await asAgent();
    const al = await readAllowance(w.lucid, w.vault, w.unit);
    const cfg = await readConfig(w.lucid, w.vault);
    const pots = await potsNow();
    const total: Record<string, bigint> = { ...al.utxo.assets };
    for (const p of pots) for (const [k, q] of Object.entries(p.assets)) total[k] = (total[k] ?? 0n) + q;
    const b = w.lucid.newTx().collectFrom([al.utxo, ...pots], spendRedeemer({ kind: "Absorb" })).readFrom([cfg.utxo]).attach.SpendingValidator(w.vault.script)
      .pay.ToContract(w.vault.address, { kind: "inline", value: over.datum ?? al.utxo.datum! }, total);
    const small = { ...blindEvaluator, evaluate: async (a: Parameters<typeof blindEvaluator.evaluate>[0]) => (await blindEvaluator.evaluate(a)).map((r) => ({ ...r, ex_units: { mem: 1000, steps: 1000 } })) };
    const cbor = (await withLogic(b, w.vault, "trade").complete({ evaluator: small, setCollateral: over.setCollateral ?? 1_500_000n })).toCBOR();
    const body = CML.Transaction.from_cbor_hex(cbor).body();
    const refsOf = (l?: CML.TransactionInputList) => [...Array(l?.len() ?? 0).keys()].map((i) => ({ txHash: l!.get(i).transaction_id().to_hex(), outputIndex: Number(l!.get(i).index()) }));
    return { cbor, inputs: (await w.lucid.utxosByOutRef([...refsOf(body.inputs()), ...refsOf(body.collateral_inputs()), ...refsOf(body.reference_inputs())])).map(resolved), al };
  }

  it("refuses an absorb that rewrites the budget's rules", async () => {
    const { al } = await built();
    const bad = await rawAbsorb({ datum: allowanceToData({ ...al.datum, maxFee: 9n }) });
    expect(evaluateAbsorb(policy(), bad.cbor, bad.inputs)).toMatchObject({ ok: false, reason: expect.stringMatching(/keeps the budget's own datum/) });
  });

  it("refuses an absorb that posts more collateral than an absorb needs", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await signAndSubmit(w.lucid, w.emulator, await w.lucid.newTx().pay.ToAddress(w.agent.address, { lovelace: 20n * ADA }).complete(), [w.a]);
    const bad = await rawAbsorb({ setCollateral: 3_000_000n });
    expect(evaluateAbsorb(policy(), bad.cbor, bad.inputs)).toMatchObject({ ok: false, reason: expect.stringMatching(/collateral/) });
  });

  it("counts absorbs against the signer's hourly rate", async () => {
    const { cbor, al, inputs } = await rawAbsorb();
    const state = { signed: [], intents: {} } as SignerState;
    const signer = createSigner({
      privateKey: w.agent.privateKey,
      policy: async () => ({ ...policyFromAllowance({ datum: al.datum, unit: w.unit, vault: w.vault, network: "Custom", slot: { zeroTime: w.lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: 1000 } }), maxTxPerHour: 1 }),
      stateStore: { load: () => state, save: () => undefined },
      resolveInputs: async () => inputs,
    });
    await expect(signer.sign(cbor)).resolves.toEqual(expect.any(String));
    await expect(signer.sign(cbor)).rejects.toThrow(/rate limit/);
  });

  it("an agent payment is no absorb", async () => {
    const built2 = await buildAgentTrade({ ...(await w.agentCtx()), pool: LP, amountIn: 2n * ADA, aToB: true, intentId: "not-absorb", purpose: "t" });
    expect(isAbsorbTx(built2.tx.toCBOR())).toBe(false);
  });
});

describe("the releaser absorbs only its own orders' pots (emulator)", () => {
  // The agent's own trade is journalled; a fill writes pots whose creating tx is checked against it.
  it("absorbs a pot made by a journalled order's fill, skips a forged one", async () => {
    w.emulator.awaitBlock(1);
    const tradeTx = (await signAndSubmit(w.lucid, w.emulator, (await buildAgentTrade({ ...(await w.agentCtx()), pool: LP, amountIn: 2n * ADA, aToB: true, intentId: "own-1", purpose: "t" })).tx, [w.agent]));
    const orderOut = (await w.lucid.utxosAt(DEVNET.orderAddress)).find((u) => u.txHash === tradeTx)!;
    const fillTx = await fill({ lovelace: 2n * ADA }, false);
    const forgedTx = await fill({ lovelace: 1n * ADA }, false);
    const q: ChainQuery = {
      txExists: async () => true, spenderOf: async () => undefined, tipMs: async () => w.emulator.now(), txMetadata: async () => undefined,
      txInputs: async (h) => (h === fillTx ? [{ txHash: tradeTx, index: orderOut.outputIndex, units: ["lovelace"], address: DEVNET.orderAddress }] : h === forgedTx ? [{ txHash: "ee".repeat(32), index: 0, units: ["lovelace"], address: w.a.address }] : undefined),
    };
    const s: AgentSession = sessionFromParts({
      lucid: w.lucid, vault: w.vault, unit: w.unit, home: mkdtempSync(join(tmpdir(), "gendo-pots-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey),
      journal: { get: () => undefined, put: () => undefined, all: () => [{ intentId: "own-1", allowance: w.unit, status: "landed", at: "", tx: { hash: tradeTx, inputs: [], ttlMs: 0 } }] },
    });
    const before = (await readAllowance(w.lucid, w.vault, w.unit)).utxo.assets.lovelace!;
    const run = await absorbOwn(s);
    expect(run.absorbed).toBe(1);
    const after = (await readAllowance(w.lucid, w.vault, w.unit)).utxo.assets.lovelace!;
    expect(after - before).toBe(2n * ADA);
    // The forged pot (1 ADA) stayed for the owners.
    const left = await potsNow();
    expect(left.some((u) => u.txHash === forgedTx)).toBe(true);
    expect(left.some((u) => u.txHash === fillTx)).toBe(false);
    // Nothing of its own left: no fee burned on the next tick.
    expect((await absorbOwn(s)).absorbed).toBe(0);
  });

  it("a fill's creating tx vouches for one pot per order it spent, not every pot it made", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await signAndSubmit(w.lucid, w.emulator, await w.lucid.newTx().pay.ToAddress(w.agent.address, { lovelace: 20n * ADA }).complete(), [w.a]);
    const before = (await potsNow()).length;
    const name_ = name();
    const b = w.lucid.newTx().pay.ToContract(w.vault.address, { kind: "inline", value: potToData(name_) }, { lovelace: 2n * ADA }).pay.ToContract(w.vault.address, { kind: "inline", value: potToData(name_) }, { lovelace: 3n * ADA });
    const shared = await signAndSubmit(w.lucid, w.emulator, await b.complete(), [w.a]);
    const q: ChainQuery = {
      txExists: async () => true, spenderOf: async () => undefined, tipMs: async () => w.emulator.now(), txMetadata: async () => undefined,
      txInputs: async (h) => (h === shared ? [{ txHash: "fa".repeat(32), index: 0, units: ["lovelace"], address: DEVNET.orderAddress }] : []),
    };
    const s: AgentSession = sessionFromParts({
      lucid: w.lucid, vault: w.vault, unit: w.unit, home: mkdtempSync(join(tmpdir(), "gendo-pots-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey),
      journal: { get: () => undefined, put: () => undefined, all: () => [{ intentId: "x", allowance: w.unit, status: "landed", at: "", tx: { hash: "fa".repeat(32), inputs: [], ttlMs: 0 } }] },
    });
    expect((await absorbOwn(s, { ignoreEvery: true })).absorbed).toBe(1);
    expect((await potsNow()).length).toBe(before + 1);
  });
});
