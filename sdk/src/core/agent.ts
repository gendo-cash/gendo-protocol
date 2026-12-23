// Builds allowance spends and never signs them. The agent process holds no key: it hands unsigned CBOR
// to the signer daemon, which applies its own policy.
import type { Assets, LucidEvolution, TxSignBuilder, UTxO } from "@lucid-evolution/lucid";
import { add, fmt, sub, withMinAda } from "./assets.js";
import { estimateMinFee, type AllowanceUtxo, type ConfigUtxo } from "./chain.js";
import { RELEASE_FEE_INLINE, RELEASE_FEE_WITH_REF, allowanceToData, heldToData, spendRedeemer, type AllowanceDatum, type PlutusAddress } from "./data.js";
import { toPlutusAddress } from "./address.js";
import { assertAgentShape } from "./guards.js";
import { INTENT_LABEL, intentHash, intentMetadata, type Intent } from "./intent.js";
import { LimitError, nextAllowance, windowFor } from "./limits.js";
import { MAX_OFFLINE_TTL_MS } from "./owner.js";
import type { Vault } from "./vault.js";
import { logicRefBytes, logicRewardAddress, resolveLogicRef, withLogic } from "./logic.js";

/** What one payment of a batch is for (an invoice number). The intent records it. */
export type Payment = { to: string; assets: Assets; ref?: string };

export type SpendRequest = {
  lucid: LucidEvolution;
  vault: Vault;
  allowance: AllowanceUtxo;
  config: ConfigUtxo;
  /** Key-locked UTxO of the agent used as collateral. Never the allowance (ledger rule). */
  collateral: UTxO;
  payments: Payment[];
  /** Idempotency key; required. Re-using it must never produce a second payment (see pay.ts). */
  intentId: string;
  purpose: string;
  ref?: string;
  /** UTxO holding the vault script as a reference script; inline script if absent. */
  refScript?: UTxO;
  /** The shared logic's reference copy; `null` carries it inline; absent looks it up (logic.ts). */
  logicRef?: UTxO | null;
  now?: number;
  /**
   * POSIX ms of the chain tip, if known. Mempools judge validity against the
   * tip's slot, which can lag the wall clock by minutes when blocks are sparse;
   * a lower bound after the tip is rejected outright. Defaults to now - 60 s.
   */
  tipMs?: number;
  /**
   * How long the tx stays submittable. Agent spends are also capped by
   * `max_tx_validity_ms` and the window; over-limit spends only by 24 h.
   * Defaults to 10 minutes.
   */
  validityMs?: number;
  /**
   * Skip the off-chain preflight and build what the caller asked for. Only for
   * demos and adversarial tests that prove the chain enforces the limits.
   */
  skipPreflight?: boolean;
};

export type BuiltSpend = {
  tx: TxSignBuilder;
  fee: bigint;
  next: AllowanceDatum;
  intent: Intent;
  validity: { lower: bigint; upper: bigint };
  /** The payments that wait at the vault until `releaseAfter` (the owners can cancel them until then). */
  held: { payee: string; releaseAfter: bigint; outputIndex: number; releaseFee: bigint }[];
};

/** Slot-aligned validity: exactly the [lower, upper] (inclusive ms) the script will see. */
export function validity(req: Omit<SpendRequest, "payments">) {
  const { lucid, allowance, config } = req;
  const d = allowance.datum;
  const now = req.now ?? Date.now();
  const lowerSlot = lucid.unixTimeToSlot(Math.min(now - 60_000, req.tipMs ?? Infinity));
  const lower = BigInt(lucid.slotToUnixTime(lowerSlot));
  const w = windowFor({ ...d, expiresAt: d.expiresAt + 10n ** 30n }, lower, lower);
  const width = BigInt(Math.min(req.validityMs ?? 10 * 60_000, Number(config.config.maxTxValidityMs)));
  let upperExcl = lower + width;
  const windowEnd = w.windowStart + d.periodMs;
  if (upperExcl > windowEnd) upperExcl = windowEnd;
  if (upperExcl > d.expiresAt) upperExcl = d.expiresAt;
  const ttlSlot = lucid.unixTimeToSlot(Number(upperExcl));
  const upperExclAligned = BigInt(lucid.slotToUnixTime(ttlSlot));
  if (ttlSlot <= lowerSlot + 60)
    throw new LimitError("TIME", "too close to a window boundary or expiry; retry after the boundary");
  return { lowerMs: Number(lower), ttlMs: Number(upperExclAligned), lower, upper: upperExclAligned - 1n };
}

/**
 * Validity for an over-limit spend. Owners may take hours to sign and `CoSignedSpend` has no on-chain time rule,
 * so the range isn't tied to the window or `max_tx_validity_ms`. It only needs a TTL to keep the tx's fate decidable.
 */
function coSignedValidity(req: SpendRequest) {
  const { lucid } = req;
  const now = req.now ?? Date.now();
  const ttl = req.validityMs ?? 10 * 60_000;
  if (ttl > MAX_OFFLINE_TTL_MS) throw new Error(`validity ${ttl} ms exceeds the ${MAX_OFFLINE_TTL_MS} ms maximum`);
  const lowerSlot = lucid.unixTimeToSlot(Math.min(now - 60_000, req.tipMs ?? Infinity));
  const lower = BigInt(lucid.slotToUnixTime(lowerSlot));
  const ttlMs = lucid.slotToUnixTime(lucid.unixTimeToSlot(now + ttl));
  return { lowerMs: Number(lower), ttlMs, lower, upper: BigInt(ttlMs) - 1n };
}

const addressKey = (a: PlutusAddress) => JSON.stringify(a, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** A payee on the allowance's list is paid directly; anyone else through a hold. */
export const isTrusted = (d: AllowanceDatum, to: string) => {
  const k = addressKey(toPlutusAddress(to));
  return d.destinations.some((x) => addressKey(x) === k);
};

/** When a payment made by a tx valid until `upper` may be released. */
export const releaseAfterOf = (req: Pick<SpendRequest, "config">, upper: bigint) => upper + req.config.config.holdMs;

/**
 * What a held payment carries for its own release: a release that references the shared logic costs
 * less. Keyed on the logic's copy as this payment found it (the forwarder is small enough to ride inline).
 */
export const releaseFeeOf = (req: Pick<SpendRequest, "logicRef">) => (req.logicRef ? RELEASE_FEE_WITH_REF : RELEASE_FEE_INLINE);

const heldDatumOf = (req: Pick<SpendRequest, "allowance" | "logicRef">, p: Payment, releaseAfter: bigint, hash: string) =>
  heldToData({
    payee: toPlutusAddress(p.to), releaseAfter, agent: req.allowance.datum.agent, allowance: req.allowance.unit.slice(56), intentHash: hash,
    releaseFee: releaseFeeOf(req),
  });

/** What each payee gets: a held payment's value less the release fee it carries. */
const payeeView = (req: Pick<SpendRequest, "allowance" | "logicRef">, payments: Payment[]): Payment[] =>
  payments.map((p) => (isTrusted(req.allowance.datum, p.to) ? p : { to: p.to, assets: sub(p.assets, { lovelace: releaseFeeOf(req) }) }));

/**
 * Each payment with its minimum ADA: at the payee, and for a held payment its release fee on top, with the
 * minimum ADA at the vault with its datum (the payee gets the held value less the fee, so that must fit the
 * payee's output). `hold` is absent for owner co-signed spends, which pay everyone directly.
 */
function normalisePayments(lucid: LucidEvolution, payments: Payment[], hold?: { req: Pick<SpendRequest, "allowance" | "vault" | "logicRef">; releaseAfter: bigint }): Payment[] {
  return payments.map((p) => {
    const direct = { to: p.to, assets: withMinAda(lucid, p.to, p.assets), ...(p.ref ? { ref: p.ref } : {}) };
    if (!hold || isTrusted(hold.req.allowance.datum, p.to)) return direct;
    const carried = add(direct.assets, { lovelace: releaseFeeOf(hold.req) });
    // Same size as the real datum: the intent hash is always 32 bytes.
    return { to: p.to, assets: withMinAda(lucid, hold.req.vault.address, carried, heldDatumOf(hold.req, p, hold.releaseAfter, "00".repeat(32))), ...(p.ref ? { ref: p.ref } : {}) };
  });
}

export function makeIntent(req: Omit<SpendRequest, "payments">, kind: Intent["kind"], payments: Payment[]): Intent {
  if (!req.intentId) throw new Error("intentId is required (idempotency key)");
  return {
    v: 1,
    id: req.intentId,
    kind,
    allowance: req.allowance.unit,
    agent: req.allowance.datum.agent,
    // canonicalJson drops an absent ref.
    payments: payments.map((p) => ({ to: p.to, assets: fmt(p.assets), ref: p.ref })),
    purpose: req.purpose,
    ref: req.ref,
    created_at: new Date(req.now ?? Date.now()).toISOString(),
  };
}

/** Datum the validator will demand; with skipPreflight, computed without limit checks. `payments` are the outputs checked against the payee list. */
export function computeNext(req: Omit<SpendRequest, "payments">, delta: Assets, fee: bigint, lower: bigint, upper: bigint, payments: Payment[]) {
  const args = {
    datum: req.allowance.datum,
    config: req.config.config,
    delta,
    fee,
    lower,
    upper,
    payTo: payments.filter((p) => isTrusted(req.allowance.datum, p.to)).map((p) => toPlutusAddress(p.to)),
    held: payments
      .filter((p) => !isTrusted(req.allowance.datum, p.to))
      .map((p) => ({ payee: toPlutusAddress(p.to), releaseAfter: releaseAfterOf(req, upper), releaseFee: releaseFeeOf(req), lovelace: p.assets.lovelace ?? 0n })),
  };
  if (!req.skipPreflight) return nextAllowance(args);
  const d = req.allowance.datum;
  const w = windowFor({ ...d, expiresAt: d.expiresAt + 10n ** 30n }, lower, lower);
  const spent = d.caps.map((c, i) => w.baseSpent[i]! + (delta[c.policy === "" ? "lovelace" : c.policy + c.name] ?? 0n));
  return { ...d, spent, windowStart: w.windowStart };
}

async function buildOnce(req: SpendRequest, payments: Payment[], fee: bigint, v: ReturnType<typeof validity>) {
  const { lucid, vault, allowance, config, collateral } = req;
  const paid = add(...payments.map((p) => p.assets));
  const delta = add(paid, { lovelace: fee });
  const next = computeNext(req, delta, fee, v.lower, v.upper, payments);
  const continuing = sub(allowance.utxo.assets, delta);
  // The intent records what each payee gets, not the release fee a held payment carries.
  const intent = makeIntent(req, "agent_spend", payeeView(req, payments));
  const hash = intentHash(intent);

  let b = lucid
    .newTx()
    .collectFrom([allowance.utxo], spendRedeemer({ kind: "AgentSpend", intentHash: hash }))
    .readFrom(req.refScript ? [config.utxo, req.refScript] : [config.utxo]);
  for (const p of payments)
    b = isTrusted(allowance.datum, p.to)
      ? b.pay.ToAddress(p.to, p.assets)
      : b.pay.ToContract(vault.address, { kind: "inline", value: heldDatumOf(req, p, releaseAfterOf(req, v.upper), hash) }, p.assets);
  b = b
    .pay.ToContract(vault.address, { kind: "inline", value: allowanceToData(next) }, continuing)
    .addSignerKey(allowance.datum.agent)
    .validFrom(v.lowerMs)
    .validTo(v.ttlMs)
    .attachMetadata(INTENT_LABEL, intentMetadata(intent));
  if (!req.refScript) b = b.attach.SpendingValidator(vault.script);
  // The fee pinned: Lucid's evaluation draft would otherwise pay the surplus over its estimate to a
  // change output, which the logic refuses.
  b = withLogic(b, vault, "pay", req.logicRef ?? undefined).setMinFee(fee);

  const tx = await b.complete({
    coinSelection: false,
    presetWalletInputs: [collateral],
    includeLeftoverLovelaceAsFee: true,
    setCollateral: (fee * 3n) / 2n + 1n,
  });
  return { tx, next, intent };
}

const lesser = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The largest fee the limits leave room for after the payments themselves:
 * the per-payment and period caps on lovelace (the fee is charged to both) and
 * `max_fee`. Throws the matching LimitError when the payments alone don't fit.
 */
export function feeRoom(req: Omit<SpendRequest, "payments">, payments: Payment[], v: ReturnType<typeof validity>, outflow?: Assets) {
  const d = req.allowance.datum;
  const paid = outflow ?? add(...payments.map((p) => p.assets));
  computeNext(req, paid, 0n, v.lower, v.upper, payments); // refuses early, with the right code
  const i = d.caps.findIndex((c) => c.policy === "" && c.name === "");
  const w = windowFor(d, v.lower, v.upper);
  const q = paid.lovelace ?? 0n;
  const rooms: { code: "TX_CAP" | "WINDOW_CAP" | "FEE"; fee: bigint }[] = [{ code: "FEE", fee: d.maxFee }];
  if (i >= 0) {
    rooms.push({ code: "TX_CAP", fee: d.caps[i]!.txCap - q });
    rooms.push({ code: "WINDOW_CAP", fee: d.caps[i]!.windowCap - w.baseSpent[i]! - q });
  }
  return rooms.reduce((a, b) => (b.fee < a.fee ? b : a));
}

/**
 * Build an unsigned AgentSpend. Two passes: measure the tx, then rebuild with
 * fee = ledger minimum + margin, so the amount charged to the cap is tight.
 */
export async function buildAgentSpend(request: SpendRequest): Promise<BuiltSpend> {
  // Looked up once: every pass, the release fee and the fee estimate see the same copy.
  const req: SpendRequest = { ...request, logicRef: (await resolveLogicRef(request.lucid, "pay", request.logicRef)) ?? null };
  const v = validity(req);
  const releaseAfter = releaseAfterOf(req, v.upper);
  const payments = normalisePayments(req.lucid, req.payments, { req, releaseAfter });
  const held = payments.flatMap((p, outputIndex) => (isTrusted(req.allowance.datum, p.to) ? [] : [{ payee: p.to, releaseAfter, outputIndex, releaseFee: releaseFeeOf(req) }]));
  const maxFee = req.allowance.datum.maxFee;

  // Pass 1: find a fee that builds, then measure the real minimum. The probe stays within what the limits allow,
  // since the fee counts against the caps and an oversized probe would refuse a payment that fits.
  const room = req.skipPreflight ? undefined : feeRoom(req, payments, v);
  let probeFee = room === undefined ? 400_000n : lesser(400_000n, room.fee);
  let probe: Awaited<ReturnType<typeof buildOnce>> | undefined;
  for (let i = 0; i < 4 && !probe; i++) {
    try {
      probe = await buildOnce(req, payments, probeFee, v);
    } catch (e) {
      if (e instanceof LimitError) throw e;
      if (room && probeFee >= room.fee) throw new LimitError(room.code, `no room for the fee: at most ${room.fee} lovelace fits under the ${room.code} limit`);
      if (i === 3) throw e;
      probeFee = room === undefined ? probeFee * 2n : lesser(probeFee * 2n, room.fee);
    }
  }
  const refBytes = (req.refScript ? req.vault.script.script.length / 2 : 0) + logicRefBytes(req.vault.network, "pay", req.logicRef ?? undefined);
  let fee = (estimateMinFee(req.lucid, probe!.tx, 1, refBytes) * 103n) / 100n + 2_000n;
  if (!req.skipPreflight && fee > maxFee) throw new LimitError("FEE", `required fee ${fee} > max_fee ${maxFee}`);

  // Pass 2: final tx; verify the fee still covers the minimum.
  let built = await buildOnce(req, payments, fee, v);
  const min = estimateMinFee(req.lucid, built.tx, 1, refBytes);
  if (min > fee) {
    fee = (min * 103n) / 100n + 2_000n;
    built = await buildOnce(req, payments, fee, v);
  }
  assertAgentShape(built.tx, req.allowance.utxo, req.collateral, { outputs: payments.length + 1, fee, withdrawals: [logicRewardAddress(req.vault.network, "pay")], held: { address: req.vault.address, outputs: held.map((h) => h.outputIndex) } });
  return { tx: built.tx, fee, next: built.next, intent: built.intent, validity: { lower: v.lower, upper: v.upper }, held };
}

export type OverLimitRequest = Omit<SpendRequest, "skipPreflight"> & {
  /** Owner key hashes that will co-sign (at least the threshold). */
  cosigners: string[];
};

/**
 * Build an unsigned over-limit spend: one tx carrying the agent's signature
 * and the owner threshold over the same body. Funds come from the allowance
 * UTxO; its datum (window accounting) is carried over unchanged. Owners top up
 * the allowance first if it holds too little.
 */
export async function buildOverLimitSpend(req: OverLimitRequest): Promise<BuiltSpend> {
  const { lucid, vault, allowance, config, collateral } = req;
  const logicRef = await resolveLogicRef(lucid, "owner", req.logicRef);
  const cfg = config.config;
  if (cfg.paused) throw new LimitError("PAUSED", "vault is paused");
  const owners = new Set(cfg.owners);
  const cos = [...new Set(req.cosigners)].filter((k) => owners.has(k));
  if (BigInt(cos.length) < cfg.threshold) throw new Error(`need ${cfg.threshold} owner co-signers, got ${cos.length}`);
  const payments = normalisePayments(lucid, req.payments);
  const v = coSignedValidity(req);
  const intent = makeIntent(req, "co_signed_spend", payments);
  const extraWitnesses = 1 + cos.length;

  const build = async (fee: bigint) => {
    const continuing = sub(allowance.utxo.assets, add(...payments.map((p) => p.assets), { lovelace: fee }));
    if (Object.values(continuing).some((x) => x < 0n))
      throw new Error("allowance UTxO holds too little for this over-limit spend; owners must top it up");
    let b = lucid
      .newTx()
      .collectFrom([allowance.utxo], spendRedeemer({ kind: "CoSignedSpend", intentHash: intentHash(intent) }))
      .readFrom(req.refScript ? [config.utxo, req.refScript] : [config.utxo]);
    for (const p of payments) b = b.pay.ToAddress(p.to, p.assets);
    b = b
      .pay.ToContract(vault.address, { kind: "inline", value: allowanceToData(allowance.datum) }, continuing)
      .addSignerKey(allowance.datum.agent);
    for (const k of cos) b = b.addSignerKey(k);
    b = b.validFrom(v.lowerMs).validTo(v.ttlMs).attachMetadata(INTENT_LABEL, intentMetadata(intent));
    if (!req.refScript) b = b.attach.SpendingValidator(vault.script);
    b = withLogic(b, vault, "owner", logicRef).setMinFee(fee);
    return b.complete({
      coinSelection: false,
      presetWalletInputs: [collateral],
      includeLeftoverLovelaceAsFee: true,
      setCollateral: (fee * 3n) / 2n + 1n,
    });
  };
  const refBytes = (req.refScript ? vault.script.script.length / 2 : 0) + logicRefBytes(vault.network, "owner", logicRef);
  let probeFee = 500_000n;
  let probe: TxSignBuilder | undefined;
  for (let i = 0; i < 4 && !probe; i++) {
    try {
      probe = await build(probeFee);
    } catch (e) {
      if (i === 3) throw e;
      probeFee *= 2n;
    }
  }
  const fee = (estimateMinFee(lucid, probe!, extraWitnesses, refBytes) * 103n) / 100n + 2_000n;
  const tx = await build(fee);
  assertAgentShape(tx, allowance.utxo, collateral, { outputs: payments.length + 1, fee, withdrawals: [logicRewardAddress(vault.network, "owner")] });
  return { tx, fee, next: allowance.datum, intent, validity: { lower: v.lower, upper: v.upper }, held: [] };
}
