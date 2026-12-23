// Signer policy. A pure function over the tx CBOR and state, so it can be tested without sockets. The chain enforces
// the hard caps; this adds what the chain can't: rate limits, a local budget, short TTLs and a second opinion on
// destinations from a config the LLM can't edit.
import { CML, type Assets } from "@lucid-evolution/lucid";
import { add, valueToAssets } from "../../core/assets.js";
import { allowanceFromData, heldFromData, potDatumHash, potFromData } from "../../core/data.js";
import { anyConfigFromData } from "../../core/legacy.js";
import { MAX_RELEASES, releaseCollateralFor } from "../../core/hold.js";
import { fromPlutusAddress } from "../../core/address.js";
import { potFitsCaps } from "../../core/pots.js";
import { logicRedeemerProblem, withdrawalsProblem } from "../../core/guards.js";
import { logicRewardAddress } from "../../core/logic.js";

export type SignerPolicy = {
  agentKeyHash: string;
  vaultAddress: string;
  /** The one allowance this signer serves (policy id + token name). The continuing output must carry it. */
  allowanceUnit: string;
  /** bech32 destinations paid directly, exact. Should mirror (or be stricter than) the on-chain list; anyone else is paid only through a hold. */
  destinations: string[];
  maxTxPerHour: number;
  /** Rolling 24 h budget per unit (`lovelace` or policy id + name). An asset with no entry may not leave. */
  maxPerDay: Assets;
  /** Refuse txs whose TTL is further than this from now (pre-signed tx shelf life). */
  maxTtlMs: number;
  /** TTL cap for co-signed escalations, which owners sign on their own machines over hours. Defaults to maxTtlMs. */
  maxCoSignedTtlMs?: number;
  allowCoSigned: boolean;
  /**
   * Sign held payments. Off by default, so a signer configured as a strict allowlist stays one; the in-process
   * signer, read off the allowance, turns it on.
   */
  allowHeld?: boolean;
  slot: { zeroTime: number; zeroSlot: number; slotLength: number };
  /** Apps this agent may trade with: its adapter's reward address (a trade's second zero withdrawal) and where orders go. */
  apps?: { adapterReward: string; orderAddress: string }[];
  /** The shared logic's reward address, whose zero withdrawal every vault tx carries. Defaults to the current logic's (testnet). */
  logicReward?: string;
};

const scriptOf = (address: string) => CML.Address.from_bech32(address).payment_cred()?.as_script()?.to_hex() ?? "";

/** Every vault tx runs the shared logic for this vault: its zero withdrawal (plus `extra`), nothing else. */
function logicProblem(tx: CML.Transaction, vaultAddress: string, logicReward: string, extra: string[] = []): string | undefined {
  return withdrawalsProblem(tx.body(), [logicReward, ...extra]) ?? logicRedeemerProblem(tx, logicReward, scriptOf(vaultAddress));
}

export type { SignerState } from "./state.js";
import type { SignerState } from "./state.js";

export type Decision = { ok: true; out: Assets; input?: string; coSigned?: true } | { ok: false; reason: string };

function isHeld(o: CML.TransactionOutput): boolean {
  const datum = o.datum()?.as_datum()?.to_cbor_hex();
  if (!datum) return false;
  try {
    heldFromData(datum);
    return true;
  } catch {
    return false;
  }
}

/** Constructor index of the spend redeemer on input 0 (the allowance): 0 AgentSpend, 1 CoSignedSpend, 3 AgentTrade. */
function spendRedeemerIndex(tx: CML.Transaction): bigint | undefined {
  const reds = tx.witness_set().redeemers();
  const map = reds?.as_map_redeemer_key_to_redeemer_val();
  if (map) {
    const ks = map.keys();
    for (let i = 0; i < ks.len(); i++)
      if (ks.get(i).tag() === CML.RedeemerTag.Spend && ks.get(i).index() === 0n) return map.get(ks.get(i))!.data().as_constr_plutus_data()?.alternative();
  }
  const legacy = reds?.as_arr_legacy_redeemer();
  for (let i = 0; legacy && i < legacy.len(); i++)
    if (legacy.get(i).tag() === CML.RedeemerTag.Spend && legacy.get(i).index() === 0n) return legacy.get(i).data().as_constr_plutus_data()?.alternative();
  return undefined;
}

function mostThatCanLand(signed: SignerState["signed"]): Assets {
  const byInput = new Map<string, Assets>();
  const alone: Assets[] = [];
  for (const { assets, input } of signed) {
    if (!input) {
      alone.push(assets);
      continue;
    }
    const most = { ...byInput.get(input) };
    for (const [unit, q] of Object.entries(assets)) if (q > (most[unit] ?? 0n)) most[unit] = q;
    byInput.set(input, most);
  }
  return add(...alone, ...byInput.values());
}

export function evaluate(policy: SignerPolicy, state: SignerState, txCbor: string, now: number): Decision {
  let tx: CML.Transaction;
  try {
    tx = CML.Transaction.from_cbor_hex(txCbor);
  } catch {
    return { ok: false, reason: "not a transaction" };
  }
  const body = tx.body();

  const req = body.required_signers();
  const signers: string[] = [];
  for (let i = 0; req && i < req.len(); i++) signers.push(req.get(i).to_hex());
  if (!signers.includes(policy.agentKeyHash)) return { ok: false, reason: "agent key is not a required signer" };
  // Co-signed means the CoSignedSpend redeemer, which the chain only accepts with the owners'
  // threshold. Extra required signers on an ordinary spend earn nothing.
  const coSigned = spendRedeemerIndex(tx) === 1n;
  if (coSigned && !policy.allowCoSigned) return { ok: false, reason: "co-signed spends are disabled for this signer" };

  // Agent and over-limit spends both draw from the allowance UTxO alone.
  if (body.inputs().len() !== 1) return { ok: false, reason: "a spend must have exactly one input, the allowance" };
  if (body.mint() || body.certs()) return { ok: false, reason: "mint/certificate not allowed" };
  // Every spend runs the shared logic: its zero withdrawal, naming this vault. A trade (AgentTrade)
  // also carries its app adapter's. Nothing else withdraws.
  const trade = !coSigned && spendRedeemerIndex(tx) === 3n;
  // Payments, trades and co-signed spends each run their own logic.
  const logicReward = policy.logicReward ?? logicRewardAddress("Preprod", coSigned ? "owner" : trade ? "trade" : "pay");
  let app: { adapterReward: string; orderAddress: string } | undefined;
  if (trade) {
    const keys = body.withdrawals()?.keys();
    const others: string[] = [];
    for (let i = 0; keys && i < keys.len(); i++) if (keys.get(i).to_address().to_bech32() !== logicReward) others.push(keys.get(i).to_address().to_bech32());
    if (others.length !== 1) return { ok: false, reason: "a trade withdraws exactly zero from the shared logic and from its app's adapter" };
    app = policy.apps?.find((a) => a.adapterReward === others[0]);
    if (!app) return { ok: false, reason: "this agent isn't allowed to trade with that app (adapter withdrawal not in the signer policy)" };
  }
  const wrong = logicProblem(tx, policy.vaultAddress, logicReward, app ? [app.adapterReward] : []);
  if (wrong) return { ok: false, reason: wrong };

  const ttl = body.ttl();
  if (ttl === undefined) return { ok: false, reason: "tx has no upper validity bound" };
  const ttlMs = policy.slot.zeroTime + (Number(ttl) - policy.slot.zeroSlot) * policy.slot.slotLength;
  const cap = coSigned ? (policy.maxCoSignedTtlMs ?? policy.maxTtlMs) : policy.maxTtlMs;
  if (ttlMs - now > cap) return { ok: false, reason: `ttl ${ttlMs - now}ms exceeds signer max ${cap}ms` };

  // Everything that leaves: the fee plus every asset paid to a destination or held for a payee.
  const paid: Assets[] = [{ lovelace: body.fee() }];
  const continuing: CML.TransactionOutput[] = [];
  const outs = body.outputs();
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    const addr = o.address().to_bech32();
    if (addr === policy.vaultAddress) {
      // A held payment may be to anyone (the owners can cancel it during the hold), but it still leaves the budget.
      if (isHeld(o) && valueToAssets(o.amount())[policy.allowanceUnit] === undefined) {
        if (!policy.allowHeld) return { ok: false, reason: "held payments (to payees off the list) are not allowed by signer policy" };
        paid.push(valueToAssets(o.amount()));
      } else continuing.push(o);
      continue;
    }
    // An escalation may pay anyone: the owners approve each payee. A trade may also pay its app's order address.
    if (!coSigned && !policy.destinations.includes(addr) && addr !== app?.orderAddress) return { ok: false, reason: `destination ${addr} not allowed by signer policy` };
    paid.push(valueToAssets(o.amount()));
  }
  if (continuing.length !== 1) return { ok: false, reason: "expected exactly one continuing output at the vault" };
  // With one input and no mint, the continuing output can only hold tokens that input held,
  // so this pins the input to the configured allowance.
  if (valueToAssets(continuing[0]!.amount())[policy.allowanceUnit] !== 1n)
    return { ok: false, reason: `continuing output does not carry allowance ${policy.allowanceUnit}` };
  const out = add(...paid);
  // The owners' threshold authorizes an escalation; the agent's own budget and rate are for its unilateral spends.
  if (coSigned) return { ok: true, out, coSigned: true };

  const hourAgo = now - 3_600_000;
  const dayAgo = now - 86_400_000;
  const recent = state.signed.filter((s) => s.at > hourAgo).length;
  if (recent >= policy.maxTxPerHour) return { ok: false, reason: `rate limit: ${recent} txs in the last hour` };
  const spends = body.inputs().get(0);
  const input = `${spends.transaction_id().to_hex()}#${spends.index()}`;
  const spentToday = mostThatCanLand(state.signed.filter((s) => s.at > dayAgo && s.input !== input));
  for (const [unit, q] of Object.entries(out)) {
    const max = policy.maxPerDay[unit];
    if (max === undefined) return { ok: false, reason: `daily budget: ${unit} has no daily limit in the signer policy` };
    const before = spentToday[unit] ?? 0n;
    if (before + q > max) return { ok: false, reason: `daily budget: ${unit} ${before} + ${q} > ${max}` };
  }

  return { ok: true, out, input };
}

/** An input (or collateral input) of a tx, as the chain holds it. */
export type ResolvedInput = { ref: string; address: string; datum: string | null; assets: Assets; /** A datum-hash output's hash (a Minswap pot). */ datumHash?: string };

/** Who the agent is, for its own releases. */
export type ReleasePolicy = {
  agentKeyHash: string;
  vaultAddress: string;
  allowanceUnit: string;
  agentAddress: string;
  network: "Preprod" | "Preview" | "Custom" | "Mainnet";
  /** To read the tx's lower bound as POSIX ms. */
  slot: { zeroTime: number; zeroSlot: number; slotLength: number };
  /** The shared logic's reward address; defaults to the current logic's on `network`. */
  logicReward?: string;
  /** The vault runs code from before the shared contract: a release carries no withdrawal at all. */
  legacy?: boolean;
};

/** Constructor index of every Spend redeemer in the tx. */
function spendRedeemers(tx: CML.Transaction): bigint[] {
  const out: bigint[] = [];
  const reds = tx.witness_set().redeemers();
  const map = reds?.as_map_redeemer_key_to_redeemer_val();
  if (map) {
    const ks = map.keys();
    for (let i = 0; i < ks.len(); i++)
      if (ks.get(i).tag() === CML.RedeemerTag.Spend) out.push(map.get(ks.get(i))!.data().as_constr_plutus_data()?.alternative() ?? -1n);
  }
  const legacy = reds?.as_arr_legacy_redeemer();
  for (let i = 0; legacy && i < legacy.len(); i++)
    if (legacy.get(i).tag() === CML.RedeemerTag.Spend) out.push(legacy.get(i).data().as_constr_plutus_data()?.alternative() ?? -1n);
  return out;
}

/** Does this tx absorb pots (a Spend redeemer with the Absorb constructor, 6)? */
export const isAbsorbTx = (txCbor: string) => spendRedeemers(CML.Transaction.from_cbor_hex(txCbor)).includes(6n);

/** The most an absorb's fee may be: it comes from the agent's own ADA, and a large fee would drain it. */
export const MAX_ABSORB_FEE = 2_000_000n;
/** The most collateral an absorb posts: what buildAbsorb sets. A larger one is only a bigger loss if the script fails. */
export const MAX_ABSORB_COLLATERAL = 1_500_000n;

/** Does this tx release a held payment (a Spend redeemer with the Release constructor, 4)? */
export const isReleaseTx = (txCbor: string) => spendRedeemers(CML.Transaction.from_cbor_hex(txCbor)).includes(4n);

const sameAssets = (a: Assets, b: Assets) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => (a[k] ?? 0n) !== 0n || (b[k] ?? 0n) !== 0n));
  return [...keys].every((k) => (a[k] ?? 0n) === (b[k] ?? 0n));
};

/**
 * The agent's own release of its own held payment: the held UTxO naming this agent and allowance is the
 * only input, spent with Release; the agent's key UTxO is only collateral (never spent); the payee gets
 * exactly the held value less its release fee, which is the whole tx fee; nothing else is output (bar the
 * collateral return to the agent). `inputs` are the tx's inputs, collateral inputs and reference inputs as
 * the chain holds them. A release costs the agent nothing: the hold pays for itself. It must also pass on
 * chain: a release whose script fails forfeits the agent's collateral (whoever submits a failing tx can
 * make that happen), so a release the chain would refuse is refused here first.
 */
export function evaluateRelease(p: ReleasePolicy, txCbor: string, inputs: ResolvedInput[]): Decision {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const body = tx.body();
  const byRef = new Map(inputs.map((i) => [i.ref, i]));
  const refs = (list: CML.TransactionInputList | undefined) =>
    list ? [...Array(list.len()).keys()].map((i) => `${list.get(i).transaction_id().to_hex()}#${list.get(i).index()}`) : [];
  const spent = refs(body.inputs());
  const collateral = refs(body.collateral_inputs());
  if ([...spent, ...collateral, ...refs(body.reference_inputs())].some((r) => !byRef.has(r))) return { ok: false, reason: "an input of this release couldn't be read from the chain" };
  // Up to MAX_RELEASES held payments, all this agent's; the ledger lists inputs sorted, and output k pays the k-th.
  if (!spent.length || spent.length > MAX_RELEASES || spent.some((r) => byRef.get(r)!.address !== p.vaultAddress))
    return { ok: false, reason: `a release spends only held payments, at most ${MAX_RELEASES}` };
  if (collateral.some((r) => byRef.get(r)!.address !== p.agentAddress)) return { ok: false, reason: "a release's collateral is the agent's own" };
  const helds: { input: ResolvedInput; d: ReturnType<typeof heldFromData> }[] = [];
  // As the contract sees them: sorted by tx hash, then index.
  const ordered = [...spent].sort((x, y) => {
    const [hx, ix] = x.split("#"), [hy, iy] = y.split("#");
    return hx! < hy! ? -1 : hx! > hy! ? 1 : Number(ix) - Number(iy);
  });
  for (const r of ordered) {
    const input = byRef.get(r)!;
    try {
      helds.push({ input, d: heldFromData(input.datum ?? "") });
    } catch {
      return { ok: false, reason: "a vault input is not a held payment" };
    }
  }
  if (helds.some(({ d }) => d.agent !== p.agentKeyHash || d.allowance !== p.allowanceUnit.slice(56))) return { ok: false, reason: "that held payment isn't this agent's" };
  const reds = spendRedeemers(tx);
  if (reds.length !== helds.length || reds.some((r) => r !== 4n)) return { ok: false, reason: "every input of a release carries the Release redeemer" };
  if (body.mint() || body.certs()) return { ok: false, reason: "a release doesn't mint or certify" };
  // It runs the shared logic for this vault, or its script fails and the agent's collateral goes.
  const wrong = p.legacy ? withdrawalsProblem(body, []) : logicProblem(tx, p.vaultAddress, p.logicReward ?? logicRewardAddress(p.network, "pay"));
  if (wrong) return { ok: false, reason: `a release: ${wrong}` };
  if (body.voting_procedures() || body.proposal_procedures() || body.donation() || body.current_treasury_value())
    return { ok: false, reason: "a release doesn't vote, propose or donate" };
  if (p.legacy && helds.length > 1) return { ok: false, reason: "an older vault releases one held payment at a time" };
  const outs = body.outputs();
  if (outs.len() !== helds.length) return { ok: false, reason: "a release has one output per held payment, nothing else" };
  for (let k = 0; k < helds.length; k++) {
    const { input, d } = helds[k]!;
    const owed = { ...input.assets, lovelace: (input.assets.lovelace ?? 0n) - d.releaseFee };
    const o = outs.get(k);
    if (o.address().to_bech32() !== fromPlutusAddress(p.network, d.payee) || o.datum() || o.script_ref() || !sameAssets(valueToAssets(o.amount()), owed))
      return { ok: false, reason: "each held payment has its own output: the payee, owed exactly the held value less its release fee, with no datum or reference script" };
  }
  const releaseFee = helds.reduce((n, { d }) => n + d.releaseFee, 0n);
  if (body.fee() !== releaseFee) return { ok: false, reason: "a release's fee is exactly the sum of its release fees" };
  const releaseAfter = helds.reduce((m, { d }) => (d.releaseAfter > m ? d.releaseAfter : m), 0n);
  // What the chain checks, so the script can't fail and cost the agent its collateral.
  const start = body.validity_interval_start();
  const lowerMs = start === undefined ? undefined : p.slot.zeroTime + (Number(start) - p.slot.zeroSlot) * p.slot.slotLength;
  if (lowerMs === undefined || BigInt(lowerMs) < releaseAfter) return { ok: false, reason: "a release's lower bound is before the hold ends" };
  const configUnit = p.allowanceUnit.slice(0, 56) + "636f6e666967";
  const config = refs(body.reference_inputs()).map((r) => byRef.get(r)).find((i) => i && i.address === p.vaultAddress && i.assets[configUnit] === 1n);
  if (!config) return { ok: false, reason: "a release reads the vault's config" };
  try {
    if (anyConfigFromData(config.datum ?? "").paused) return { ok: false, reason: "the vault's config is paused" };
  } catch {
    return { ok: false, reason: "the vault's config doesn't read" };
  }
  const ret = body.collateral_return();
  if (!ret || ret.address().to_bech32() !== p.agentAddress) return { ok: false, reason: "a release's collateral returns to the agent" };
  const total = body.total_collateral();
  if (total === undefined || total > releaseCollateralFor(releaseFee)) return { ok: false, reason: "a release posts no more collateral than its fee needs" };
  return { ok: true, out: {} };
}

/**
 * The agent's own absorb of its own budget's pots: the budget and pots naming it, plus the agent's key inputs
 * paying the fee; the budget's one continuing output holds exactly their value; the agent gets only change. It
 * must also pass on chain (a failing absorb forfeits the agent's collateral): the budget reinvests, the wallet
 * isn't paused, and every pot's token is one the budget caps. Anyone could forge a pot; this rule also keeps
 * the agent's key off someone else's money, whose token this agent's budget has no cap for.
 */
export function evaluateAbsorb(p: ReleasePolicy, txCbor: string, inputs: ResolvedInput[]): Decision {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const body = tx.body();
  const byRef = new Map(inputs.map((i) => [i.ref, i]));
  const refs = (list: CML.TransactionInputList | undefined) =>
    list ? [...Array(list.len()).keys()].map((i) => `${list.get(i).transaction_id().to_hex()}#${list.get(i).index()}`) : [];
  const spent = refs(body.inputs());
  const collateral = refs(body.collateral_inputs());
  if ([...spent, ...collateral, ...refs(body.reference_inputs())].some((r) => !byRef.has(r))) return { ok: false, reason: "an input of this absorb couldn't be read from the chain" };
  const policyId = p.allowanceUnit.slice(0, 56);
  const name = p.allowanceUnit.slice(56);
  const atVault = spent.map((r) => byRef.get(r)!).filter((i) => i.address === p.vaultAddress);
  if (spent.some((r) => { const a = byRef.get(r)!.address; return a !== p.vaultAddress && a !== p.agentAddress; })) return { ok: false, reason: "an absorb spends only its budget, its pots and the agent's own ADA" };
  const budget = atVault.filter((i) => i.assets[p.allowanceUnit] === 1n);
  if (budget.length !== 1) return { ok: false, reason: "an absorb spends exactly this agent's budget" };
  const pots = atVault.filter((i) => i !== budget[0]);
  if (!pots.length) return { ok: false, reason: "an absorb carries at least one pot" };
  const namesIt = (i: ResolvedInput) => {
    if (i.datumHash) return i.datumHash === potDatumHash(name);
    try {
      return potFromData(i.datum ?? "").allowance === name;
    } catch {
      return false;
    }
  };
  if (pots.some((i) => Object.keys(i.assets).some((u) => u.startsWith(policyId)) || !namesIt(i))) return { ok: false, reason: "an absorb only takes pots naming this budget, with no wallet token" };
  const reds = spendRedeemers(tx);
  if (reds.length !== atVault.length || reds.some((r) => r !== 6n)) return { ok: false, reason: "every budget and pot input of an absorb carries the Absorb redeemer" };
  if (body.mint() || body.certs() || body.voting_procedures() || body.proposal_procedures() || body.donation() || body.current_treasury_value()) return { ok: false, reason: "an absorb doesn't mint, certify, vote, propose or donate" };
  const wrong = p.legacy ? withdrawalsProblem(body, []) : logicProblem(tx, p.vaultAddress, p.logicReward ?? logicRewardAddress(p.network, "trade"));
  if (wrong) return { ok: false, reason: `an absorb: ${wrong}` };
  const owed = add(budget[0]!.assets, ...pots.map((i) => i.assets));
  const outs = body.outputs();
  let continuing = 0;
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    const addr = o.address().to_bech32();
    if (o.script_ref()) return { ok: false, reason: "an absorb's outputs carry no reference script" };
    if (addr === p.vaultAddress) {
      continuing++;
      if (!sameAssets(valueToAssets(o.amount()), owed)) return { ok: false, reason: "an absorb's budget output holds exactly the budget plus its pots" };
      const datum = o.datum()?.as_datum()?.to_cbor_hex();
      const norm = (hex: string) => CML.PlutusData.from_cbor_hex(hex).to_cbor_hex();
      if (!datum || norm(datum) !== norm(budget[0]!.datum ?? "")) return { ok: false, reason: "an absorb keeps the budget's own datum, unchanged" };
    } else if (addr !== p.agentAddress) return { ok: false, reason: "an absorb pays nobody but the budget and the agent's own change" };
  }
  if (continuing !== 1) return { ok: false, reason: "an absorb has one budget output" };
  if (body.fee() > MAX_ABSORB_FEE) return { ok: false, reason: `an absorb's fee is at most ${MAX_ABSORB_FEE} lovelace` };
  // What the chain checks, so the script can't fail and cost the agent its collateral.
  if (collateral.some((r) => byRef.get(r)!.address !== p.agentAddress)) return { ok: false, reason: "an absorb's collateral is the agent's own" };
  const ret = body.collateral_return();
  if (!ret || ret.address().to_bech32() !== p.agentAddress) return { ok: false, reason: "an absorb's collateral returns to the agent" };
  const total = body.total_collateral();
  if (total === undefined || total > MAX_ABSORB_COLLATERAL) return { ok: false, reason: `an absorb posts at most ${MAX_ABSORB_COLLATERAL} lovelace of collateral` };
  const configUnit = policyId + "636f6e666967";
  const config = refs(body.reference_inputs()).map((r) => byRef.get(r)).find((i) => i && i.address === p.vaultAddress && i.assets[configUnit] === 1n);
  if (!config) return { ok: false, reason: "an absorb reads the wallet's config" };
  try {
    if (anyConfigFromData(config.datum ?? "").paused) return { ok: false, reason: "the wallet is paused" };
    const d = allowanceFromData(budget[0]!.datum ?? "");
    if (!d.reinvest) return { ok: false, reason: "this budget doesn't reinvest" };
    if (pots.some((i) => !potFitsCaps(i.assets, d.caps))) return { ok: false, reason: "a pot holds a token this budget has no limit for" };
  } catch {
    return { ok: false, reason: "the budget or the wallet's config doesn't read" };
  }
  return { ok: true, out: {} };
}
