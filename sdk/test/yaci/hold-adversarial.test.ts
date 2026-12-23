// Holds against the real ledger: a compromised agent key, a stranger or a lone
// owner builds each attack blind (no SDK checks, no local script evaluation), so only the
// vault script and the ledger stand in the way. The honest pay-through-hold, release and
// cancel prove the harness's shapes are accepted.
import { beforeAll, describe, expect, it } from "vitest";
import { CML, type UTxO } from "@lucid-evolution/lucid";
import { toPlutusAddress } from "../../src/core/address.js";
import { sub } from "../../src/core/assets.js";
import { MAX_RELEASE_FEE, RELEASE_FEE_INLINE, allowanceToData, configToData, heldToData, mintRedeemer, spendRedeemer, type AllowanceDatum, type HeldDatum } from "../../src/core/data.js";
import { buildCancel, buildRelease, heldOutputs, type HeldUtxo } from "../../src/core/hold.js";
import * as owner from "../../src/core/owner.js";
import { allowanceName, makeVault } from "../../src/core/vault.js";
import { INTENT, SCRIPT_FAILURE, attack, blindEvaluator, buildAttack, rawNext, setPayee, type Attack, type Ctx } from "./attacker.js";
import {
  ADA, MAX_VALIDITY_MS, NETWORK, TARGET, grant, readAllowance, readConfig, refHolderScript, signSubmit, sleep, submitRaw, tipMs, treasuryUtxos,
  waitForConfig, yaciWorld, type Key, type World,
} from "./world.js";

const HOLD = 30_000n;
const SETUP_MS = TARGET === "preprod" ? 3_600_000 : 600_000;
const WAIT_MS = TARGET === "preprod" ? 3_600_000 : 600_000;
let w: World;
let unit: string;
let token: string;

async function ctx(): Promise<Ctx> {
  const { lucid, vault, refScript, collateral, agent } = w;
  return { lucid, vault, refScript, collateral, agent, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit) };
}

/** Slot-aligned validity anchored at the chain tip, as the attacker builds it. */
async function span() {
  const t = Math.min(Date.now(), await tipMs());
  return { from: w.lucid.slotToUnixTime(w.lucid.unixTimeToSlot(t)), to: w.lucid.slotToUnixTime(w.lucid.unixTimeToSlot(t + 90_000)) };
}

/** The datum the vault demands of a held payment to the stranger from a tx valid until `to`. */
const heldDatum = (to: number, over: Partial<HeldDatum> = {}): HeldDatum => ({
  payee: toPlutusAddress(w.stranger.address), releaseAfter: BigInt(to) + HOLD, agent: w.agent.pkh, allowance: token, intentHash: INTENT, releaseFee: 500_000n, ...over,
});

/** An agent spend whose only payment is one output at the vault (by default an honest held payment). */
async function payHeld(o: { lovelace?: bigint; datum?: (to: number) => HeldDatum; assets?: Record<string, bigint>; extra?: Partial<Attack> } = {}) {
  const v = await span();
  return attack(ctx, {
    validity: v,
    payments: [],
    extraOutputs: [{ to: w.vault.address, assets: o.assets ?? { lovelace: o.lovelace ?? 3n * ADA }, datum: heldToData((o.datum ?? heldDatum)(v.to)) }],
    ...o.extra,
  });
}

const hashOf = (cbor: string) => CML.hash_transaction(CML.Transaction.from_cbor_hex(cbor).body()).to_hex();

async function eventually<T>(get: () => Promise<T | undefined>, timeoutMs = 300_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await get().catch(() => undefined);
    if (v !== undefined) return v;
    await sleep(3000);
  }
  throw new Error("condition not met before timeout (provider lag or a real failure)");
}

const heldBy = (txHash: string) => eventually(async () => heldOutputs(await w.lucid.utxosAt(w.vault.address), w.vault).find((h) => h.utxo.txHash === txHash));

/** An honest held payment of `lovelace` to the stranger; lands, and returns the held UTxO. */
async function honestHold(lovelace: bigint, over: Partial<HeldDatum> = {}): Promise<HeldUtxo> {
  for (let attempt = 1; ; attempt++) {
    const v = await span();
    const cbor = await buildAttack(await ctx(), { validity: v, payments: [], extraOutputs: [{ to: w.vault.address, assets: { lovelace }, datum: heldToData(heldDatum(v.to, over)) }] });
    const r = await submitRaw(cbor);
    if (r.ok) return heldBy(hashOf(cbor));
    if (attempt >= 6 || !/BadInputsUTxO|All inputs are spent/.test(r.body)) throw new Error(`honest hold refused: ${r.body.slice(0, 300)}`);
    await sleep(10_000);
  }
}

/** A raw tx spending vault UTxOs with the given redeemers: `payer` funds the fee; `signers` are required signers. */
async function spendHeld(inputs: { utxos: UTxO[]; redeemer: string }[], o: { pay: { to: string; assets: Record<string, bigint> }[]; signers?: Key[]; payer?: Key; from?: number }) {
  const payer = o.payer ?? w.c;
  w.lucid.selectWallet.fromPrivateKey(payer.privateKey);
  const v = await span();
  let b = w.lucid.newTx();
  for (const i of inputs) b = b.collectFrom(i.utxos, i.redeemer);
  b = b.readFrom([(await readConfig(w.lucid, w.vault)).utxo, w.refScript]);
  for (const p of o.pay) b = b.pay.ToAddress(p.to, p.assets);
  for (const k of o.signers ?? []) b = b.addSignerKey(k.pkh);
  b = b.validFrom(o.from ?? v.from).validTo(v.to);
  const tx = await b.complete({ evaluator: blindEvaluator });
  let s = tx.sign.withPrivateKey(payer.privateKey);
  for (const k of o.signers ?? []) if (k !== payer) s = s.sign.withPrivateKey(k.privateKey);
  return submitRaw((await s.complete()).toCBOR());
}

const RELEASE = spendRedeemer({ kind: "Release" });
const CANCEL = spendRedeemer({ kind: "Cancel" });
const expectRefused = (r: { ok: boolean; body: string }) => {
  expect(r.ok, r.body.slice(0, 300)).toBe(false);
  expect(r.body).toMatch(SCRIPT_FAILURE);
};
const waitTip = async (ms: bigint) => {
  while (BigInt(await tipMs()) < ms) await sleep(3000);
};
/** What the payee is owed: the held value less the release fee the hold carries. */
const owed = (h: HeldUtxo) => ({ ...h.utxo.assets, lovelace: h.utxo.assets.lovelace! - h.datum.releaseFee });
const payee = (h: HeldUtxo) => [{ to: w.stranger.address, assets: owed(h) }];

beforeAll(async () => {
  w = await yaciWorld({ holdMs: HOLD });
  setPayee(w.payee.address);
  unit = await grant(w, { caps: [{ policy: "", name: "", windowCap: 100n * ADA, txCap: 40n * ADA }] });
  token = unit.slice(56);
}, SETUP_MS);

describe("paying through a hold", () => {
  it("honest: an agent's payment to a stranger, held at the vault, is accepted", async () => {
    const h = await honestHold(3n * ADA);
    expect(h.datum.payee).toEqual(toPlutusAddress(w.stranger.address));
  }, WAIT_MS);

  it("1. paying a stranger directly, with no held output, is refused", async () =>
    expectRefused(await attack(ctx, { payments: [{ to: w.stranger.address, assets: { lovelace: 3n * ADA } }] })), WAIT_MS);

  it("2. a held output released before upper + hold_ms is refused", async () =>
    expectRefused(await payHeld({ datum: (to) => heldDatum(to, { releaseAfter: BigInt(to) + HOLD - 5_000n }) })), WAIT_MS);

  it("2b. a held output carrying a release fee over the cap is refused", async () =>
    expectRefused(await payHeld({ datum: (to) => heldDatum(to, { releaseFee: MAX_RELEASE_FEE + 1n }) })), WAIT_MS);

  it("3a. a held output naming another agent is refused", async () =>
    expectRefused(await payHeld({ datum: (to) => heldDatum(to, { agent: w.stranger.pkh }) })), WAIT_MS);

  it("3b. a held output naming another allowance is refused", async () =>
    expectRefused(await payHeld({ datum: (to) => heldDatum(to, { allowance: "00".repeat(28) }) })), WAIT_MS);

  it("3c. a held output naming another intent is refused", async () =>
    expectRefused(await payHeld({ datum: (to) => heldDatum(to, { intentHash: "2f".repeat(32) }) })), WAIT_MS);

  it("4a. a held output carrying the allowance token is refused", async () => {
    const c = await ctx();
    const fee = 1_500_000n;
    expectRefused(await payHeld({
      assets: { lovelace: 3n * ADA, [unit]: 1n },
      extra: { continuing: { assets: sub(c.allowance.utxo.assets, { lovelace: 3n * ADA + fee, [unit]: 1n }) } },
    }));
  }, WAIT_MS);

  it("4b. a held output with a reference script is refused", async () => {
    const c = await ctx();
    const v = await span();
    const fee = 1_500_000n;
    const delta = { lovelace: 3n * ADA + fee };
    expectRefused(await attack(ctx, {
      validity: v,
      payments: [],
      continuing: { assets: sub(c.allowance.utxo.assets, delta), datum: allowanceToData(rawNext(c.allowance.datum, delta, BigInt(v.from))) },
      tweak: (b) => b.pay.ToAddressWithData(w.vault.address, { kind: "inline", value: heldToData(heldDatum(v.to)) }, { lovelace: 3n * ADA }, refHolderScript()),
    }));
  }, WAIT_MS);

  it("11. a held output still counts against the caps: one over the tx cap is refused", async () =>
    expectRefused(await payHeld({ lovelace: 41n * ADA })), WAIT_MS);
});

describe("release", () => {
  let a: HeldUtxo, b: HeldUtxo, c: HeldUtxo;
  beforeAll(async () => {
    a = await honestHold(3n * ADA);
    b = await honestHold(2n * ADA);
    c = await honestHold(2n * ADA);
  }, SETUP_MS);

  it("5. release before release_after is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [a.utxo], redeemer: RELEASE }], { pay: payee(a) })), WAIT_MS);

  it("6a. release to someone other than the payee is refused", async () => {
    await waitTip([a, b, c].reduce((m, h) => (h.datum.releaseAfter > m ? h.datum.releaseAfter : m), 0n));
    expectRefused(await spendHeld([{ utxos: [a.utxo], redeemer: RELEASE }], { pay: [{ to: w.c.address, assets: owed(a) }] }));
  }, WAIT_MS);

  it("6b. release paying the payee less than the held value less its fee is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [a.utxo], redeemer: RELEASE }], { pay: [{ to: w.stranger.address, assets: sub(owed(a), { lovelace: 1n * ADA }) }] })), WAIT_MS);

  it("6c. release paying the payee the whole held value (keeping no release fee) is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [a.utxo], redeemer: RELEASE }], { pay: [{ to: w.stranger.address, assets: a.utxo.assets }] })), WAIT_MS);

  it("7. releasing two held UTxOs with one payee output (double satisfaction) is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [b.utxo, c.utxo], redeemer: RELEASE }], { pay: payee(b) })), WAIT_MS);

  it("honest: anyone releases a held payment after its hold; the payee gets the value less its release fee", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    await signSubmit(w.lucid, async () => buildRelease(w.lucid, w.vault, await readConfig(w.lucid, w.vault), a, { tipMs: await tipMs(), refScript: w.refScript, validityMs: 90_000 }), [w.c]);
    await eventually(async () => (await w.lucid.utxosAt(w.stranger.address)).find((u) => u.assets.lovelace === owed(a).lovelace && Object.keys(u.assets).length === 1));
  }, WAIT_MS);

  it("honest: a hold sized for a release without the reference script (0.75 ADA) is released without it", async () => {
    // Only a real ledger checks collateral: the release posts 150% of its whole 0.75 ADA fee.
    const h = await honestHold(3n * ADA, { releaseFee: RELEASE_FEE_INLINE });
    await waitTip(h.datum.releaseAfter);
    w.lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    await signSubmit(w.lucid, async () => buildRelease(w.lucid, w.vault, await readConfig(w.lucid, w.vault), h, { tipMs: await tipMs(), validityMs: 90_000 }), [w.c]);
    await eventually(async () => (await w.lucid.utxosAt(w.stranger.address)).find((u) => u.assets.lovelace === owed(h).lovelace && Object.keys(u.assets).length === 1));
  }, WAIT_MS);

  it("8. release while paused is refused", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const paused = await signSubmit(w.lucid, async () => owner.pause(w.lucid, w.vault, await readConfig(w.lucid, w.vault), [w.a.pkh, w.b.pkh]), [w.a, w.b]);
    await waitForConfig(w.lucid, w.vault, paused);
    try {
      expectRefused(await spendHeld([{ utxos: [b.utxo], redeemer: RELEASE }], { pay: payee(b) }));
    } finally {
      w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
      const resumed = await signSubmit(w.lucid, async () => owner.unpause(w.lucid, w.vault, await readConfig(w.lucid, w.vault), [w.a.pkh, w.b.pkh]), [w.a, w.b]);
      await waitForConfig(w.lucid, w.vault, resumed);
    }
  }, WAIT_MS);
});

describe("cancel", () => {
  let d: HeldUtxo;
  beforeAll(async () => {
    d = await honestHold(3n * ADA);
  }, SETUP_MS);

  it("9. cancel by a non-owner is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [d.utxo], redeemer: CANCEL }], { pay: [{ to: w.vault.address, assets: d.utxo.assets }], signers: [w.stranger], payer: w.stranger })), WAIT_MS);

  it("10. cancel sending the value anywhere but the vault is refused", async () =>
    expectRefused(await spendHeld([{ utxos: [d.utxo], redeemer: CANCEL }], { pay: [{ to: w.a.address, assets: d.utxo.assets }], signers: [w.a], payer: w.a })), WAIT_MS);

  it("honest: one owner cancels it back to the treasury, whole", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const hash = await signSubmit(w.lucid, async () => buildCancel(w.lucid, w.vault, await readConfig(w.lucid, w.vault), d, w.a.pkh, { refScript: w.refScript, validityMs: 90_000 }), [w.a]);
    const back = await eventually(async () => (await treasuryUtxos(w.lucid, w.vault)).find((u) => u.txHash === hash));
    expect(back.assets).toEqual(d.utxo.assets);
  }, WAIT_MS);
});

describe("one-click creation", () => {
  /** A creation (owners a + b, threshold 2) minting one allowance: signed by `signers`; its token at the vault or (`misplaced`) at a. */
  async function initWith(signers: Key[], misplaced = false) {
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const seed = (await w.lucid.wallet().getUtxos()).find((u) => Object.keys(u.assets).length === 1)!;
    const ref = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const vault = makeVault(NETWORK, ref);
    const u = vault.hash + allowanceName(ref);
    const cfg = { owners: [w.a.pkh, w.b.pkh], threshold: 2n, paused: false, maxTxValidityMs: MAX_VALIDITY_MS, apps: [], holdMs: HOLD };
    const now = BigInt(Date.now());
    const d: AllowanceDatum = {
      agent: w.agent.pkh, destinations: [], caps: [{ policy: "", name: "", windowCap: 5n * ADA, txCap: 5n * ADA }], spent: [0n],
      windowStart: now, periodMs: 86_400_000n, expiresAt: now + 86_400_000n, maxFee: 2n * ADA, apps: [], reinvest: false,
    };
    let b = w.lucid.newTx().collectFrom([seed])
      .mintAssets({ [vault.configUnit]: 1n, [u]: 1n }, mintRedeemer("InitConfig")).attach.MintingPolicy(vault.script)
      .pay.ToContract(vault.address, { kind: "inline", value: configToData(cfg) }, { lovelace: 2n * ADA, [vault.configUnit]: 1n });
    b = misplaced
      ? b.pay.ToAddress(w.a.address, { lovelace: 2n * ADA, [u]: 1n })
      : b.pay.ToContract(vault.address, { kind: "inline", value: allowanceToData(d) }, { lovelace: 5n * ADA, [u]: 1n });
    for (const k of signers) b = b.addSignerKey(k.pkh);
    const tx = await b.complete({ evaluator: blindEvaluator });
    let s = tx.sign.withPrivateKey(w.a.privateKey);
    for (const k of signers) if (k !== w.a) s = s.sign.withPrivateKey(k.privateKey);
    return submitRaw((await s.complete()).toCBOR());
  }

  it("12a. an allowance created at init without the owners' threshold is refused", async () => expectRefused(await initWith([w.a])), WAIT_MS);

  it("12b. an allowance token at init that lands outside the vault is refused", async () => expectRefused(await initWith([w.a, w.b], true)), WAIT_MS);
});

describe("forged held UTxOs", () => {
  let forged: HeldUtxo;
  beforeAll(async () => {
    w.lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    const datum = heldToData({ payee: toPlutusAddress(w.stranger.address), releaseAfter: 0n, agent: w.agent.pkh, allowance: token, intentHash: INTENT, releaseFee: 500_000n });
    const hash = await signSubmit(w.lucid, () => w.lucid.newTx().pay.ToContract(w.vault.address, { kind: "inline", value: datum }, { lovelace: 3n * ADA }).validTo(Date.now() + 90_000).complete(), [w.stranger]);
    forged = await heldBy(hash);
  }, SETUP_MS);

  it("13a. releasing a forged held UTxO alongside a treasury input is refused", async () => {
    const t = (await treasuryUtxos(w.lucid, w.vault))[0]!;
    expectRefused(await spendHeld([{ utxos: [forged.utxo, t], redeemer: RELEASE }], { pay: [...payee(forged), { to: w.stranger.address, assets: t.assets }], payer: w.stranger }));
  }, WAIT_MS);

  it("13b. releasing a forged held UTxO alongside the allowance input is refused", async () => {
    const al = (await readAllowance(w.lucid, w.vault, unit)).utxo;
    expectRefused(await spendHeld([{ utxos: [forged.utxo, al], redeemer: RELEASE }], { pay: [...payee(forged), { to: w.stranger.address, assets: al.assets }], payer: w.stranger }));
  }, WAIT_MS);

  it("13c. a forged held UTxO released alone moves only its own value (accepted)", async () => {
    w.lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    await signSubmit(w.lucid, async () => buildRelease(w.lucid, w.vault, await readConfig(w.lucid, w.vault), forged, { tipMs: await tipMs(), refScript: w.refScript, validityMs: 90_000 }), [w.stranger]);
  }, WAIT_MS);
});
