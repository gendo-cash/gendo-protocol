// The paying agent's surface, shared by the MCP server and the demo LLM agent. Holds no key and runs no owner
// operation: the signer daemon signs payments, and over-limit payments go to the owners as unsigned files.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialToAddress, type Assets, type LucidEvolution, type Network, type UTxO } from "@lucid-evolution/lucid";
import { buildOverLimitSpend, isTrusted, type Payment } from "../core/agent.js";
import { fromPlutusAddress } from "../core/address.js";
import { heldFromData, type ConfigDatum } from "../core/data.js";
import { awaitSettled, readAllowance, readConfig } from "../core/chain.js";
import { MAX_RELEASES, RELEASE_COLLATERAL_UTXO, buildReleases, heldOutputs } from "../core/hold.js";
import { MAX_POTS_PER_ABSORB, buildAbsorb, potFitsCaps, potsOf } from "../core/pots.js";
import { assemble, describeTx } from "../core/cosign.js";
import { AlreadyPaid, assertNotPaid, blockfrostQuery, txFacts, txFate, type ChainQuery, type IntentJournal } from "../core/idempotency.js";
import { FileJournal } from "./journal.js";
import { INTENT_LABEL } from "../core/intent.js";
import { floorDiv, unitOf } from "../core/limits.js";
import { offlineTtlMs } from "../core/owner.js";
import { payOnce } from "../core/pay.js";
import { connect, providerFromEnv } from "../core/provider.js";
import { requestWitness } from "./signer/client.js";
import { HeldLog, type HeldRecord, type HeldStore } from "./held-log.js";
import { feeFundsError, plainError } from "./wallet.js";
import { withMinAda } from "../core/assets.js";
import { makeVault, type Vault } from "../core/vault.js";
import { appFor, catalogue } from "../core/apps/catalogue.js";
import { appModule, registeredApps, type AppName } from "../core/apps/registry.js";
import { tradeOnce } from "../core/trade.js";
import { hexToUtf8 } from "../core/bytes.js";

export type AgentSession = {
  lucid: LucidEvolution;
  vault: Vault;
  unit: string;
  home: string;
  q: ChainQuery;
  journal: IntentJournal;
  sign: (txCbor: string) => Promise<string>;
  refScript?: { txHash: string; outputIndex: number };
  /** The payments this agent sent through a hold (see held-log.ts). */
  held: HeldStore;
  /** Runs agent txs one at a time: a release must never spend the collateral a payment is about to post. */
  lock: <T>(run: () => Promise<T>) => Promise<T>;
};

function oneAtATime(): AgentSession["lock"] {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>) => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
}

const adapterRefs = new WeakMap<AgentSession, Map<string, UTxO>>();

/**
 * The Minswap adapter's reference script, found once per session: it sits at the always-fail holder
 * and never moves, while scanning the holder fetches every script parked there. Not found yet is
 * not remembered (it may be published later).
 */
export async function sessionAdapterRef(s: AgentSession, network: Network, app: AppName = "minswap"): Promise<UTxO | undefined> {
  const known = adapterRefs.get(s)?.get(app);
  if (known) return known;
  const found = await appModule(app)?.findAdapterRef(s.lucid, network);
  if (found) adapterRefs.set(s, (adapterRefs.get(s) ?? new Map<string, UTxO>()).set(app, found));
  return found;
}

/**
 * A session from parts already in hand (gendo-agent: chain through the server, an in-process signer). The journal
 * and held log are files in `home` unless given (the server keeps a hosted agent's in its database).
 */
export function sessionFromParts(p: Omit<AgentSession, "journal" | "held" | "lock"> & Partial<Pick<AgentSession, "journal" | "held">>): AgentSession {
  return { ...p, journal: p.journal ?? new FileJournal(join(p.home, "intents.jsonl")), held: p.held ?? new HeldLog(join(p.home, "held.jsonl")), lock: oneAtATime() };
}

/** `home` is a VAULT_HOME joined to the vault (`vault join <id>`); it holds no key. */
export async function openSession(opts: { home: string; unit: string; signerSocket: string }): Promise<AgentSession> {
  const statePath = join(opts.home, "state.json");
  if (!existsSync(statePath)) throw new Error(`${statePath} not found: run \`vault join <id>\` with VAULT_HOME=${opts.home}`);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const cfg = providerFromEnv();
  const lucid = await connect(cfg);
  if (state.network !== lucid.config().network) throw new Error(`vault is on ${state.network}, VAULT_NETWORK is ${lucid.config().network}`);
  return sessionFromParts({
    lucid,
    vault: makeVault(lucid.config().network!, state.seed),
    unit: opts.unit,
    home: opts.home,
    q: blockfrostQuery(cfg.blockfrostUrl, cfg.blockfrostProjectId),
    sign: (cbor) => requestWitness(opts.signerSocket, cbor),
    refScript: state.refScript,
  });
}

const ada = (lovelace: bigint) => Number(lovelace) / 1e6;

export type PaymentStatus =
  | { status: "pending"; settles_at: string }
  | { status: "settled" }
  | { status: "cancelled"; note: string }
  | { status: "unknown" };

/**
 * The held payment `txHash` made for this agent and allowance, written to the record (a record lost to a
 * crash). Undefined when the tx holds nothing for it; "unreadable" when neither the indexer nor the vault
 * can show its outputs.
 */
async function heldInTx(s: AgentSession, intentId: string, txHash: string): Promise<HeldRecord | undefined | "unreadable"> {
  const network = s.lucid.config().network as Network;
  const name = s.unit.slice(56);
  type Out = { address: string; output_index: number; inline_datum?: string | null };
  const viaIndexer = ((await s.q.getJson?.(`/txs/${txHash}/utxos`)) as { outputs?: Out[] } | undefined)?.outputs;
  const outs: Out[] | undefined =
    viaIndexer ??
    (await s.lucid.utxosAt(s.vault.address)).filter((u) => u.txHash === txHash).map((u) => ({ address: u.address, output_index: u.outputIndex, inline_datum: u.datum ?? null }));
  if (!viaIndexer && !outs.length) return "unreadable";
  for (const o of outs) {
    if (o.address !== s.vault.address || !o.inline_datum) continue;
    try {
      const d = heldFromData(o.inline_datum);
      if (d.allowance !== name) continue;
      const rec: HeldRecord = { intentId, tx: txHash, outputIndex: o.output_index, payee: fromPlutusAddress(network, d.payee), settlesAt: Number(d.releaseAfter), state: "pending" };
      s.held.add(rec);
      return rec;
    } catch {
      // not a held payment
    }
  }
  return undefined;
}

const CANCELLED = { status: "cancelled" as const, note: "The owner cancelled this payment; the money went back to them." };

/** The tx that spent `tx#index`: Blockfrost says so directly; a devnet indexer is scanned (the payee's, then the vault's recent txs). */
async function spenderOf(s: AgentSession, r: HeldRecord): Promise<string | undefined> {
  const direct = await s.q.spenderOf(r.tx, r.outputIndex);
  if (typeof direct === "string") return direct;
  if (direct === null || !s.q.getJson) return undefined;
  for (const address of [r.payee, s.vault.address]) {
    const txs = (await s.q.getJson(`/addresses/${address}/transactions?order=desc&count=50`)) as { tx_hash: string }[] | undefined;
    for (const t of Array.isArray(txs) ? txs : []) {
      const u = (await s.q.getJson(`/txs/${t.tx_hash}/utxos`)) as { inputs?: { tx_hash: string; output_index: number; reference?: boolean; collateral?: boolean }[] } | undefined;
      if (u?.inputs?.some((i) => i.tx_hash === r.tx && i.output_index === r.outputIndex && !i.reference && !i.collateral)) return t.tx_hash;
    }
  }
  return undefined;
}

/**
 * Where a payment stands. A held payment is pending until it leaves the vault; then the tx that spent it
 * says which way: a release pays the payee (settled), an owner's cancel pays the vault (cancelled).
 * Only this agent's own records count, so a hold someone else put at the vault never shows up here.
 */
export async function paymentStatus(s: AgentSession, intentId: string): Promise<PaymentStatus> {
  let r = s.held.byIntent(intentId);
  if (!r) {
    const j = s.journal.get(intentId);
    if (!j) return { status: "unknown" };
    // Its record may have been lost (a crash between sending and writing it): look at the tx itself.
    const found = await heldInTx(s, intentId, j.tx.hash);
    if (found === "unreadable") return { status: "unknown" };
    if (!found) return j.status === "landed" || (await s.q.txExists(j.tx.hash)) ? { status: "settled" } : { status: "unknown" };
    r = found;
  }
  if (r.state === "settled") return { status: "settled" };
  if (r.state === "cancelled") return CANCELLED;
  const pending = { status: "pending" as const, settles_at: new Date(r.settlesAt).toISOString() };
  const waiting = (await s.lucid.utxosAt(s.vault.address)).some((u) => u.txHash === r.tx && u.outputIndex === r.outputIndex);
  // Still at the vault, or sent but not landed yet.
  if (waiting || !(await s.q.txExists(r.tx))) return pending;
  const by = r.releasedBy ?? (await spenderOf(s, r));
  if (!by) return { status: "unknown" };
  const outs = ((await s.q.getJson?.(`/txs/${by}/utxos`)) as { outputs?: { address: string }[] } | undefined)?.outputs ?? [];
  const state = by === r.releasedBy || outs.some((o) => o.address === r.payee) ? "settled" : outs.some((o) => o.address === s.vault.address) ? "cancelled" : undefined;
  if (!state) return { status: "unknown" };
  s.held.update(intentId, { state });
  return state === "settled" ? { status: "settled" } : CANCELLED;
}
/** Amounts an LLM reads easily: ADA for lovelace, raw quantity for tokens. */
const human = (unit: string, q: bigint) => (unit === "lovelace" ? { asset: "ADA", amount: ada(q) } : { asset: unit, amount: Number(q) });

/** The agent's key address must hold a pure-ADA UTxO: the ledger takes collateral only from a key address. */
export async function agentWalletFor(s: AgentSession, agentPkh: string) {
  const addr = credentialToAddress(s.lucid.config().network!, { type: "Key", hash: agentPkh });
  const collateral = (await s.lucid.utxosAt(addr)).find((u) => Object.keys(u.assets).length === 1 && !u.scriptRef);
  if (!collateral) throw Object.assign(new Error(`agent address ${addr} needs a pure-ADA UTxO for collateral (a few tADA)`), { code: "NO_COLLATERAL" });
  s.lucid.selectWallet.fromAddress(addr, [collateral]);
  const [ref] = s.refScript ? await s.lucid.utxosByOutRef([s.refScript]) : [];
  return { collateral, refScript: ref?.scriptRef ? (ref as UTxO) : undefined };
}

/** What the agent may spend right now, and the rules it spends under. */
export async function budget(s: AgentSession) {
  const [al, cfg, tip] = await Promise.all([readAllowance(s.lucid, s.vault, s.unit), readConfig(s.lucid, s.vault), s.q.tipMs()]);
  const d = al.datum;
  const now = BigInt(tip ?? Date.now());
  const started = now >= d.windowStart;
  const k = started ? floorDiv(now - d.windowStart, d.periodMs) : 0n;
  const windowStart = d.windowStart + k * d.periodMs;
  const network = s.lucid.config().network as Network;
  return {
    paused: cfg.config.paused,
    expires_at: new Date(Number(d.expiresAt)).toISOString(),
    period_resets_at: new Date(Number(windowStart + d.periodMs)).toISOString(),
    max_fee_ada: ada(d.maxFee),
    limits: d.caps.map((c, i) => {
      const unit = unitOf(c.policy, c.name);
      const spent = k === 0n ? d.spent[i]! : 0n;
      const left = c.windowCap - spent;
      return {
        asset: human(unit, 0n).asset,
        per_payment: human(unit, c.txCap).amount,
        per_period: human(unit, c.windowCap).amount,
        spent_this_period: human(unit, spent).amount,
        left_this_period: human(unit, left).amount,
        largest_payment_now: human(unit, left < c.txCap ? left : c.txCap).amount,
      };
    }),
    approved_payees: d.destinations.map((a) => fromPlutusAddress(network, a)),
    apps: appsOf(network, d.apps, cfg.config),
    held_in_allowance: Object.fromEntries(Object.entries(al.utxo.assets).map(([u, q]) => [u === "lovelace" ? "ADA" : u, human(u, q).amount])),
    note: "The fee counts toward the ADA limits. per_payment caps each transaction, so a pay_batch total must fit under it. Payments over a limit need the owners: use request_approval. A swap counts its amount plus the app's fees and deposit; what comes back goes to the vault's treasury, not to this budget, unless the budget reinvests.",
  };
}

/** The apps this agent may trade with right now (granted, enabled on the vault, deployed here), with the vault's rules. */
function appsOf(network: Network, granted: string[], config: ConfigDatum) {
  return granted.flatMap((name) => {
    const mod = appModule(name);
    const found = mod ? appFor(name, network) : undefined;
    const enabled = mod && found ? config.apps.find((a) => a.adapter === mod.adapter(network).hash) : undefined;
    const view = mod && found && enabled ? mod.agentView(found.network, enabled.settings) : undefined;
    if (!found || !view) return [];
    return [{ app: name, title: found.app.title, ...view }];
  });
}

/** What to do about each refusal, phrased for an agent. */
export const NEXT_STEP: Record<string, string> = {
  TX_CAP: "Over the per-payment limit. Call request_approval with the same intent_id; don't split it into smaller payments.",
  WINDOW_CAP: "Over this period's budget. Wait for period_resets_at (see get_budget), or call request_approval.",
  DESTINATION: "Payee is not approved. Do not retry. Report it; only the owners can approve a payee.",
  PAUSED: "The owners paused all spending. Stop and report it.",
  TIME: "Too close to a period boundary or the expiry. Retry after the boundary, or report an expiring allowance.",
  EXPIRED: "The allowance has expired. Stop and report it.",
  FEE: "The fee is above the allowed max. Report it; don't raise fees.",
  UNCAPPED_ASSET: "That asset isn't in the allowance. Report it.",
  NO_COLLATERAL: "The agent's own address needs a few tADA for collateral. Report it to the operator.",
  SIGNER_REFUSED: "The signer refused it: its own rate or daily limit, its payee list, or a different tx for an intent it already signed. Report the reason; don't retry with a new intent_id.",
  SCRIPT_OR_LEDGER: "Rejected by the chain. Report it with the reason; don't retry blindly.",
  APP: "Not allowed by the wallet's app rules (app not enabled or not allowed for you, or a pool the owners didn't approve). Report it; only the owners can change them.",
};

const toAssets = (amount_ada?: number, asset?: { unit: string; quantity: number }): Assets => {
  if (asset) return { [asset.unit]: BigInt(asset.quantity), ...(amount_ada ? { lovelace: BigInt(Math.round(amount_ada * 1e6)) } : {}) };
  if (amount_ada === undefined || !(amount_ada > 0)) throw new Error("amount_ada must be positive");
  return { lovelace: BigInt(Math.round(amount_ada * 1e6)) };
};

export type PaymentRequest = { to: string; amount_ada?: number; asset?: { unit: string; quantity: number }; intent_id: string; purpose: string };

/** The ADA at the agent's own key address: its collateral (never spent: a hold pays its own release). */
async function feeFunds(s: AgentSession, agentPkh: string) {
  const address = credentialToAddress(s.lucid.config().network!, { type: "Key", hash: agentPkh });
  const lovelace = (await s.lucid.utxosAt(address)).filter((u) => Object.keys(u.assets).length === 1 && !u.scriptRef).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);
  return { address, lovelace };
}

/** What the agent can spend, as a wallet would show it: no limits, payees or holds, just amounts and on or off. */
export async function balance(s: AgentSession) {
  const [al, cfg, tip] = await Promise.all([readAllowance(s.lucid, s.vault, s.unit), readConfig(s.lucid, s.vault), s.q.tipMs()]);
  const d = al.datum;
  const now = BigInt(tip ?? Date.now());
  const k = now >= d.windowStart ? floorDiv(now - d.windowStart, d.periodMs) : 0n;
  const i = d.caps.findIndex((c) => c.policy === "" && c.name === "");
  const cap = d.caps[i];
  const left = cap ? cap.windowCap - (k === 0n ? d.spent[i]! : 0n) : 0n;
  // The allowance keeps its own minimum ADA; only the rest can leave.
  const reserve = withMinAda(s.lucid, s.vault.address, { [s.unit]: 1n }, al.utxo.datum ?? undefined).lovelace ?? 0n;
  const held = (al.utxo.assets.lovelace ?? 0n) - reserve;
  const spendable = [left, held].reduce((a, b) => (b < a ? b : a));
  const most = cap && cap.txCap < spendable ? cap.txCap : spendable;
  const vaultUtxos = await s.lucid.utxosAt(s.vault.address);
  // What the payees will get: each held value less the release fee it carries.
  const pending = heldOutputs(
    s.held.all().filter((r) => r.state === "pending").flatMap((r) => vaultUtxos.filter((u) => u.txHash === r.tx && u.outputIndex === r.outputIndex)),
    s.vault,
  ).map((h) => (h.utxo.assets.lovelace ?? 0n) - h.datum.releaseFee);
  const off = cfg.config.paused ? "this wallet has been turned off by its owner" : now >= d.expiresAt ? "this wallet has expired" : undefined;
  return {
    status: off ? ("off" as const) : ("on" as const),
    ...(off ? { reason: off } : {}),
    balance_ada: ada(spendable > 0n ? spendable : 0n),
    deposit_ada: ada(reserve),
    max_per_payment_ada: ada(most > 0n ? most : 0n),
    ...(cap ? { budget_ada: ada(cap.windowCap), budget_used_ada: ada(cap.windowCap - left), budget_resets_at: new Date(Number(d.windowStart + (k + 1n) * d.periodMs)).toISOString() } : {}),
    pending: { count: pending.length, ada: ada(pending.reduce((n, x) => n + x, 0n)) },
  };
}

export type WalletPayResult =
  | { status: "sent"; tx: string; settles_at: string; note?: string }
  | { status: "already_sent"; tx: string }
  | { status: "failed"; error: string };

/**
 * Pay like a wallet: "sent, settles at T", or a plain sentence. A payment to anyone off the trusted list
 * settles when its hold ends; it is recorded so the agent can release it and report its status.
 */
export async function walletPay(
  s: AgentSession,
  p: { to: string; amount_ada: number; intent_id: string; purpose: string },
  /** The refusal as the policy gave it, before it becomes a plain sentence: the owners' report needs its code. */
  onBlocked?: (raw: Extract<Awaited<ReturnType<typeof pay>>, { status: "blocked" }>) => void,
): Promise<WalletPayResult> {
  return s.lock(async () => {
    const r = await pay(s, p);
    // The record before anything else: a read failing after this must not lose a payment that went out.
    let settles = Date.now();
    if (r.status === "paid")
      for (const h of r.held) {
        if (!s.held.byIntent(p.intent_id)) s.held.add({ intentId: p.intent_id, tx: r.tx, outputIndex: h.outputIndex, payee: h.payee, settlesAt: Number(h.releaseAfter), state: "pending" });
        settles = Math.max(settles, Number(h.releaseAfter));
      }
    if (r.status === "already_paid") return { status: "already_sent", tx: r.tx };
    if (r.status === "blocked") {
      onBlocked?.(r);
      const fees = await feeFunds(s, (await readAllowance(s.lucid, s.vault, s.unit)).datum.agent).catch(() => undefined);
      const b = await balance(s).catch(() => undefined);
      const lovelace = (x?: number) => (x === undefined ? undefined : BigInt(Math.round(x * 1e6)));
      // Fee funds explain a fee-type failure only, never a refusal (off, over the max, not enough funds).
      const feeType = !r.code || ["FEE", "SCRIPT_OR_LEDGER", "NO_COLLATERAL"].includes(r.code);
      const short = feeType && fees ? feeFundsError(fees.lovelace, fees.address) : undefined;
      const error = short ?? plainError({ code: r.code, message: r.reason ?? "" }, { availableLovelace: lovelace(b?.balance_ada), maxPerPaymentLovelace: lovelace(b?.max_per_payment_ada) });
      return { status: "failed", error };
    }
    return {
      status: "sent", tx: r.tx, settles_at: new Date(settles).toISOString(),
      ...(r.held.length ? { note: "It waits until settles_at before it goes out, and the owner can undo it in gendo until then. Tell them so." } : {}),
    };
  });
}

export type ReleaseRun = { released: string[]; skipped: { intentId: string; why: "not_yet" | "no_collateral" | "gone" | "error"; error?: string }[] };

export type AbsorbRun = { absorbed: number; tx?: string; why?: "not_reinvesting" | "no_pots" | "no_collateral" | "error"; error?: string };

/** The least ADA at the agent's own address for an absorb: its fee and collateral. */
const ABSORB_MIN_ADA = 3_000_000n;
/** Absorb at most this often per agent: each absorb's fee comes from the agent's own ADA, and pots keep. */
export const ABSORB_EVERY_MS = 3_600_000;
const lastAbsorb = new WeakMap<AgentSession, number>();

/**
 * Move this agent's own orders' pots back into its budget: only pots whose creating tx spends an order
 * output of a trade this agent journalled (fills and refunds both do), never one it can't prove. Anyone can
 * forge a pot at the vault, and absorbing it would burn the agent's ADA on someone else's donation, so
 * forged pots are left for the owners. At most `MAX_POTS_PER_ABSORB` per tx. Runs under the session's lock.
 */
export async function absorbOwn(s: AgentSession, opts: { ignoreEvery?: boolean } = {}): Promise<AbsorbRun> {
  return s.lock(async () => {
    const entries = s.journal.all?.() ?? [];
    if (!entries.length) return { absorbed: 0, why: "no_pots" };
    const network = s.lucid.config().network as Network;
    const al = await readAllowance(s.lucid, s.vault, s.unit);
    if (!al.datum.reinvest) return { absorbed: 0, why: "not_reinvesting" };
    const atVault = await s.lucid.utxosAt(s.vault.address);
    const name = s.unit.slice(56);
    const candidates = potsOf(atVault, s.vault, name).filter((u) => potFitsCaps(u.assets, al.datum.caps));
    if (!candidates.length) return { absorbed: 0, why: "no_pots" };
    const myTxs = new Set(entries.map((e) => e.tx.hash));
    const orderAddresses = new Set(registeredApps().flatMap((m) => (appFor(m.name, network) ? [m.orderAddress(network)] : [])));
    // How many pots each creating tx can vouch for: one per order of this agent's that it spent (a fill or
    // a refund does). A batcher may fill someone else's order in the same tx, so a tx never vouches for more.
    const vouches = new Map<string, number>();
    const mine: UTxO[] = [];
    for (const u of candidates) {
      if (!vouches.has(u.txHash)) {
        const inputs = await s.q.txInputs(u.txHash); // unknown: not proven
        vouches.set(u.txHash, inputs?.filter((i) => i.address !== undefined && orderAddresses.has(i.address) && myTxs.has(i.txHash)).length ?? 0);
      }
      const left = vouches.get(u.txHash)!;
      if (left > 0) {
        vouches.set(u.txHash, left - 1);
        mine.push(u);
      }
    }
    if (!mine.length) return { absorbed: 0, why: "no_pots" };
    const now = Date.now();
    const last = lastAbsorb.get(s);
    if (!opts.ignoreEvery && last !== undefined && now - last < ABSORB_EVERY_MS && mine.length < MAX_POTS_PER_ABSORB) return { absorbed: 0, why: "no_pots" };
    const batch = mine.slice(0, MAX_POTS_PER_ABSORB);
    const own = credentialToAddress(network, { type: "Key", hash: al.datum.agent });
    const funds = (await s.lucid.utxosAt(own)).filter((x) => Object.keys(x.assets).length === 1 && !x.scriptRef);
    if (funds.reduce((n, x) => n + (x.assets.lovelace ?? 0n), 0n) < ABSORB_MIN_ADA) return { absorbed: 0, why: "no_collateral" };
    const config = await readConfig(s.lucid, s.vault);
    const [ref] = s.refScript ? await s.lucid.utxosByOutRef([s.refScript]) : [];
    const refScript = ref?.scriptRef ? (ref as UTxO) : undefined;
    try {
      s.lucid.selectWallet.fromAddress(own, funds);
      const tx = await buildAbsorb(s.lucid, s.vault, config, al, batch, { now, ...(refScript ? { refScript } : {}) });
      const cbor = tx.toCBOR();
      const signed = (await assemble(s.lucid, cbor, [await s.sign(cbor)])).toCBOR();
      const hash = await s.lucid.wallet().submitTx(signed);
      await awaitSettled(s.lucid, signed);
      lastAbsorb.set(s, now);
      return { absorbed: batch.length, tx: hash };
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (isTokenRejection(message)) throw e;
      return { absorbed: 0, why: "error", error: message.split("\n")[0]!.slice(0, 200) };
    }
  });
}

/** A token the server no longer takes: the caller must ask for a new one, not just try again later. */
export const isTokenRejection = (message: string) => /bad agent token|doesn't recognize this agent's token|\b401\b/i.test(message);

/**
 * Release this agent's own matured holds: only payments it recorded sending, still waiting at the vault,
 * whose hold the chain's tip has passed, several per tx. Each hold pays its own share of the release; the agent only
 * posts its key UTxO as collateral, and without one big enough nothing is tried. A hold that already left the vault (released by someone, or cancelled by an
 * owner) is settled from the chain and never tried again. Runs under the session's lock.
 */
export async function releaseMatured(s: AgentSession): Promise<ReleaseRun> {
  return s.lock(async () => {
    const run: ReleaseRun = { released: [], skipped: [] };
    const all = s.held.all().filter((r) => r.state === "pending");
    if (!all.length) return run;
    const tip = (await s.q.tipMs()) ?? Date.now() - 60_000;
    // Nothing due: no more reads (this runs every 30 s, on the same read budget as everything the agent does).
    for (const r of all) if (r.settlesAt > tip) run.skipped.push({ intentId: r.intentId, why: "not_yet" });
    const pending = all.filter((r) => r.settlesAt <= tip);
    if (!pending.length) return run;
    const atVault = await s.lucid.utxosAt(s.vault.address);
    const agent = (await readAllowance(s.lucid, s.vault, s.unit)).datum.agent;
    const config = await readConfig(s.lucid, s.vault);
    const [ref] = s.refScript ? await s.lucid.utxosByOutRef([s.refScript]) : [];
    const refScript = ref?.scriptRef ? (ref as UTxO) : undefined;
    // The hold pays its own fee; the agent only posts its largest pure-ADA UTxO as collateral.
    const own = credentialToAddress(s.lucid.config().network!, { type: "Key", hash: agent });
    const mine = (await s.lucid.utxosAt(own)).filter((x) => Object.keys(x.assets).length === 1 && !x.scriptRef);
    const collateral = mine.reduce<UTxO | undefined>((a, x) => (!a || (x.assets.lovelace ?? 0n) > (a.assets.lovelace ?? 0n) ? x : a), undefined);
    const ready: { r: (typeof pending)[number]; held: NonNullable<ReturnType<typeof heldOutputs>[number]> }[] = [];
    for (const r of pending) {
      const u = atVault.find((x) => x.txHash === r.tx && x.outputIndex === r.outputIndex);
      if (!u) {
        // Gone from the vault, or not landed yet: only a hold that has left the vault is final.
        if (await s.q.txExists(r.tx)) {
          const st = await paymentStatus(s, r.intentId);
          if (st.status !== "pending") {
            // Left the vault (released, cancelled, or by a spender the provider can't name): never retried, never guessed.
            run.skipped.push({ intentId: r.intentId, why: "gone" });
            continue;
          }
        }
        run.skipped.push({ intentId: r.intentId, why: "not_yet" });
        continue;
      }
      if (!collateral || (collateral.assets.lovelace ?? 0n) < RELEASE_COLLATERAL_UTXO) {
        run.skipped.push({ intentId: r.intentId, why: "no_collateral" });
        continue;
      }
      const [held] = heldOutputs([u], s.vault);
      if (!held) {
        run.skipped.push({ intentId: r.intentId, why: "gone" });
        continue;
      }
      ready.push({ r, held });
    }
    // Several in one tx: they share its fixed cost (an older vault releases one at a time).
    const current = makeVault(s.vault.network, s.vault.seed).hash === s.vault.hash;
    const size = current ? MAX_RELEASES : 1;
    for (let i = 0; i < ready.length; i += size) {
      const batch = ready.slice(i, i + size);
      // One failing batch never stops the others; a token the server stopped taking does (the caller renews it).
      try {
        s.lucid.selectWallet.fromAddress(own, mine);
        const tx = await buildReleases(s.lucid, s.vault, config, batch.map((x) => x.held), { tipMs: tip, collateral: collateral!, ...(refScript ? { refScript } : {}) });
        const cbor = tx.toCBOR();
        const signed = (await assemble(s.lucid, cbor, [await s.sign(cbor)])).toCBOR();
        const hash = await s.lucid.wallet().submitTx(signed);
        await awaitSettled(s.lucid, signed);
        for (const { r } of batch) {
          s.held.update(r.intentId, { state: "settled", releasedBy: hash });
          run.released.push(r.intentId);
        }
      } catch (e) {
        const message = String((e as Error)?.message ?? e);
        if (isTokenRejection(message)) throw e;
        for (const { r } of batch) run.skipped.push({ intentId: r.intentId, why: "error", error: message.split("\n")[0]!.slice(0, 200) });
      }
    }
    return run;
  });
}

/** Pay once per intent id. Never throws for a refusal: returns it with the next step. */
export async function pay(s: AgentSession, p: PaymentRequest) {
  return spendAsAgent(s, p.intent_id, p.purpose, () => [{ to: p.to, assets: toAssets(p.amount_ada, p.asset) }]);
}

/** The most payments in one batch: the vault's budget benchmark covers ten outputs at the largest allowance sizes. */
export const MAX_BATCH = 10;

export type PaymentBatch = { payments: { to: string; amount_ada: number; ref?: string }[]; intent_id: string; purpose: string };

/** Where a batch's refusal needs a different next step from a single payment's. */
const BATCH_NEXT_STEP: Record<string, string> = {
  TX_CAP: "The batch's total is over the per-payment limit, which caps each transaction. Pay fewer of these per batch, each smaller batch with its own new intent_id. Never split one invoice: a single payment over the limit needs request_approval.",
  DESTINATION: "A payee in this batch is not approved. Pay the others as a new batch with a new intent_id, and report the unapproved payee: only the owners can approve one.",
};

/** Pay several approved payees in one transaction, for one fee, once per intent id. Never throws for a refusal. */
export async function payBatch(s: AgentSession, b: PaymentBatch) {
  return s.lock(() => payBatchUnlocked(s, b));
}

async function payBatchUnlocked(s: AgentSession, b: PaymentBatch) {
  if (b.payments.length === 0 || b.payments.length > MAX_BATCH)
    return { status: "blocked" as const, code: "BATCH_SIZE", reason: `a batch holds 1 to ${MAX_BATCH} payments, not ${b.payments.length}`, next_step: `Split it into batches of at most ${MAX_BATCH}, each with its own intent_id.` };
  const refs = b.payments.flatMap((p) => (p.ref ? [p.ref] : []));
  const twice = refs.find((r, i) => refs.indexOf(r) !== i);
  if (twice !== undefined)
    return { status: "blocked" as const, code: "BATCH_DUPLICATE", reason: `two payments in this batch are for ${twice}`, next_step: "Pay each invoice once. Remove the duplicate and call pay_batch again." };
  // Only trusted payees ride in a batch: a new payee's payment is held, and each hold is followed by its own intent id.
  const { datum } = await readAllowance(s.lucid, s.vault, s.unit);
  const stranger = b.payments.find((p) => { try { return !isTrusted(datum, p.to); } catch { return true; } });
  if (stranger)
    return { status: "blocked" as const, code: "BATCH_NEW_PAYEE", reason: `${stranger.to.slice(0, 20)}… is new to this wallet`, next_step: "Pay new payees with pay, one at a time, and batch only the payees you've been trusted to pay." };
  const r = await spendAsAgent(s, b.intent_id, b.purpose, () => b.payments.map((p) => ({ to: p.to, assets: toAssets(p.amount_ada), ...(p.ref ? { ref: p.ref } : {}) })));
  if (r.status === "blocked") return { ...r, next_step: BATCH_NEXT_STEP[r.code] ?? r.next_step };
  return r.status === "paid" ? { ...r, payments: b.payments.length } : r;
}

/** One agent spend at most once per intent id; refusals come back with a code and the next step. */
async function spendAsAgent(s: AgentSession, intentId: string, purpose: string, payments: () => Payment[]) {
  try {
    const w = await agentWalletFor(s, (await readAllowance(s.lucid, s.vault, s.unit)).datum.agent);
    const r = await payOnce(
      {
        lucid: s.lucid,
        vault: s.vault,
        allowanceUnit: s.unit,
        collateral: w.collateral,
        refScript: w.refScript,
        payments: payments(),
        intentId,
        purpose,
        ref: intentId,
      },
      { q: s.q, journal: s.journal, sign: s.sign },
    );
    return r.status === "paid"
      ? { status: "paid" as const, tx: r.txHash, fee_ada: ada(r.built.fee), held: r.built.held }
      : { status: "already_paid" as const, tx: r.txHash, note: "This intent_id was paid before; nothing new was sent." };
  } catch (e) {
    const err = e as Error & { code?: string };
    const code = err.code ?? (err.message.startsWith("signer refused:") ? "SIGNER_REFUSED" : "SCRIPT_OR_LEDGER");
    return {
      status: "blocked" as const,
      code,
      reason: err.message.split("\n")[0]?.slice(0, 300),
      next_step: NEXT_STEP[code] ?? NEXT_STEP.SCRIPT_OR_LEDGER,
    };
  }
}

/** An over-limit request handed to the owners' inbox, with the agent's witness. */
export type ApprovalInbox = (req: { cbor: string; agentWitness: string; intentId: string; purpose: string; reason: string }) => Promise<{ id: string } | { error: string }>;

/** The gendo server's inbox named by GENDO_SERVER and GENDO_AGENT_TOKEN (gendo-agent sets them), or none. */
export function inboxFromEnv(env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch): ApprovalInbox | undefined {
  const server = env.GENDO_SERVER;
  const token = env.GENDO_AGENT_TOKEN;
  if (!server || !token) return undefined;
  return async (req) => {
    const res = await fetchFn(`${server.replace(/\/$/, "")}/requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    return res.ok && body.id ? { id: body.id } : { error: body.error ?? `server answered ${res.status}` };
  };
}

/**
 * Prepare an over-limit payment for the owners. Writes an unsigned tx to
 * `<home>/approvals/<intent_id>.cbor` that owners check (`vault tx describe`) and
 * sign on their own machines; the agent operator adds the agent's witness.
 */
export async function requestApproval(s: AgentSession, p: PaymentRequest & { reason: string }, inbox: ApprovalInbox | undefined = inboxFromEnv()) {
  return s.lock(() => requestApprovalUnlocked(s, p, inbox));
}

async function requestApprovalUnlocked(s: AgentSession, p: PaymentRequest & { reason: string }, inbox: ApprovalInbox | undefined) {
  try {
    const current = await readAllowance(s.lucid, s.vault, s.unit);
    await assertNotPaid(s.q, s.journal, s.unit, current.utxo.txHash, p.intent_id, INTENT_LABEL);
    const config = await readConfig(s.lucid, s.vault);
    const dir = join(s.home, "approvals");
    const file = join(dir, `${p.intent_id.replace(/[^\w.-]/g, "_")}.cbor`);
    // A request built earlier that can still land is sent again unchanged: the signer re-signs
    // the same body, while a new body for the same intent would wait for the old one's TTL.
    let cbor: string | undefined;
    if (existsSync(file)) {
      const old = readFileSync(file, "utf8").trim();
      if ((await txFate(s.q, txFacts(s.lucid, old), (await s.q.tipMs()) ?? Date.now(), 0)) === "unknown") cbor = old;
    }
    if (!cbor) {
      const w = await agentWalletFor(s, current.datum.agent);
      const built = await buildOverLimitSpend({
        lucid: s.lucid,
        vault: s.vault,
        allowance: current,
        config,
        collateral: w.collateral,
        refScript: w.refScript,
        tipMs: await s.q.tipMs(),
        payments: [{ to: p.to, assets: toAssets(p.amount_ada, p.asset) }],
        intentId: p.intent_id,
        purpose: `${p.purpose} (owner approval: ${p.reason.slice(0, 80)})`,
        cosigners: config.config.owners.slice(0, Number(config.config.threshold)),
        // Owners sign on their own machines: give them hours, not the agent's minutes.
        validityMs: Number(process.env.VAULT_TX_TTL_MS ?? offlineTtlMs(s.lucid.config().network!)),
      });
      cbor = built.tx.toCBOR();
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, cbor);
    }
    const ttlSlot = describeTx(cbor).validity.ttlSlot;
    const expires_at = ttlSlot ? new Date(s.lucid.slotToUnixTime(Number(ttlSlot))).toISOString() : undefined;
    if (inbox) {
      const sent = await inbox({ cbor, agentWitness: await s.sign(cbor), intentId: p.intent_id, purpose: p.purpose, reason: p.reason });
      if ("error" in sent) return { status: "blocked" as const, code: "SERVER", reason: sent.error };
      return {
        status: "awaiting_owners" as const,
        request_id: sent.id,
        expires_at,
        note: "The owners see it in their inbox. Any other payment from this allowance before they sign makes it stale; if it goes dead, call request_approval again with the same intent_id.",
      };
    }
    return {
      status: "awaiting_owners" as const,
      file,
      expires_at,
      note: "Hand this file to the owners. Any other payment from this allowance before they submit it makes it stale; if they report it dead, call request_approval again with the same intent_id.",
    };
  } catch (e) {
    if (e instanceof AlreadyPaid) return { status: "already_paid" as const, tx: e.txHash };
    const err = e as Error & { code?: string };
    return { status: "blocked" as const, code: err.code ?? "ERROR", reason: err.message.split("\n")[0]?.slice(0, 300) };
  }
}

export type SwapRequest = { app: string; pool: string; amount_ada?: number; asset?: { unit: string; quantity: number }; intent_id: string; purpose: string };

/** Place one swap per intent id through an enabled, granted app. Never throws for a refusal. */
export async function swap(s: AgentSession, p: SwapRequest) {
  return s.lock(() => swapUnlocked(s, p));
}

async function swapUnlocked(s: AgentSession, p: SwapRequest) {
  try {
    const network = s.lucid.config().network as Network;
    const mod = appModule(p.app);
    if (!mod) throw Object.assign(new Error(`unknown app ${p.app}`), { code: "APP" });
    const found = appFor(mod.name, network);
    if (!found) throw Object.assign(new Error(`${catalogue().find((a) => a.name === mod.name)?.title ?? mod.name} isn't available on ${network}`), { code: "APP" });
    const pool = await mod.resolvePool(s.lucid, found.network, p.pool);
    // Selling ADA (amount_ada) or one of the pool's two assets (asset); anything else is refused, never guessed.
    const sellingAda = !p.asset;
    const unitIn = sellingAda ? "lovelace" : p.asset!.unit;
    if (unitIn !== pool.assetA && unitIn !== pool.assetB)
      throw Object.assign(new Error(`${sellingAda ? "ADA" : unitIn} isn't in that pool (${pool.label})`), { code: "APP" });
    if (!sellingAda && !Number.isSafeInteger(p.asset!.quantity))
      throw Object.assign(new Error("a token quantity must be a whole number (raw units)"), { code: "APP" });
    if (sellingAda && !(p.amount_ada! > 0)) throw Object.assign(new Error("amount_ada must be positive"), { code: "APP" });
    const amountIn = sellingAda ? BigInt(Math.round(p.amount_ada! * 1e6)) : BigInt(p.asset!.quantity);
    const aToB = unitIn === pool.assetA;
    const al = await readAllowance(s.lucid, s.vault, s.unit);
    const w = await agentWalletFor(s, al.datum.agent);
    const adapterRef = await sessionAdapterRef(s, network, mod.name);
    const r = await tradeOnce(
      {
        app: mod.name,
        lucid: s.lucid, vault: s.vault, allowanceUnit: s.unit, collateral: w.collateral, refScript: w.refScript, // A stale reference (an older adapter) is ignored: the current script is attached inline instead.
        adapterRef,
        pool: pool.lpName, amountIn, aToB, intentId: p.intent_id, purpose: p.purpose, ref: p.intent_id,
      },
      { q: s.q, journal: s.journal, sign: s.sign },
    );
    if (r.status === "already-traded") return { status: "already_placed" as const, tx: r.txHash, note: "This intent_id was traded before; nothing new was sent." };
    const out = aToB ? pool.assetB : pool.assetA;
    return {
      status: "placed" as const,
      tx: r.txHash,
      selling: human(sellingAda ? "lovelace" : p.asset!.unit, amountIn),
      minimum_receive: human(out, r.built.order.minimumReceive),
      expires_at: new Date(Number(r.built.order.expiry)).toISOString(),
      fee_ada: ada(r.built.fee),
      budget_used_ada: ada((r.built.orderValue.lovelace ?? 0n) + r.built.fee),
      ...(sellingAda ? { of_which: { swapped_ada: ada(amountIn), app_deposit_and_fees_ada: ada((r.built.orderValue.lovelace ?? 0n) - amountIn), network_fee_ada: ada(r.built.fee) } } : {}),
      note: `${found.app.title}: ${mod.filledBy} fill it (on preprod, sometimes hours later). ${al.datum.reinvest ? "Proceeds come back to this budget" : "Proceeds go to the wallet's savings, which only the owners spend"}; if it isn't filled by expires_at, it can be refunded. Check it with order_status.`,
    };
  } catch (e) {
    const err = e as Error & { code?: string };
    const code = err.code ?? (err.message.startsWith("signer refused:") ? "SIGNER_REFUSED" : "SCRIPT_OR_LEDGER");
    return { status: "blocked" as const, code, reason: err.message.split("\n")[0]?.slice(0, 300), next_step: NEXT_STEP[code] ?? NEXT_STEP.SCRIPT_OR_LEDGER };
  }
}

/** Where a swap stands: pending, filled (and what arrived at the vault) or refunded. */
export async function orderStatusOf(s: AgentSession, tx: string) {
  const network = s.lucid.config().network as Network;
  const get = s.q.getJson?.bind(s.q);
  const deployed = registeredApps().flatMap((mod) => {
    const found = appFor(mod.name, network);
    return found ? [{ mod, found }] : [];
  });
  if (!deployed.length || !get) return { status: "unknown" as const, note: "This connection can't read order history." };
  const placed = (await get(`/txs/${tx}/utxos`)) as { outputs?: { address: string; inline_datum?: string | null }[] } | undefined;
  for (const { mod, found } of deployed) {
    const o = placed?.outputs?.find((x) => x.address === found.network.orderAddress);
    const order = o?.inline_datum ? mod.orderFromData(o.inline_datum) : null;
    if (!order) continue;
    const pool = await mod.resolvePool(s.lucid, found.network, order.poolId).catch(() => undefined);
    if (!pool) break;
    const [inUnit, outUnit] = order.sells && order.buys ? [order.sells, order.buys] : order.aToB ? [pool.assetA, pool.assetB] : [pool.assetB, pool.assetA];
    const st = await mod.orderStatus(get, { app: mod.name, orderTx: tx, orderAddress: found.network.orderAddress, vaultAddress: s.vault.address, inUnit, outUnit, minimumReceive: order.minimumReceive });
    if (st.status === "filled" || st.status === "refunded")
      return { status: st.status, tx: st.tx, received_by_vault: Object.fromEntries(Object.entries(st.received).map(([u, q]) => [u === "lovelace" ? "ADA" : u, human(u, q).amount])) };
    return st;
  }
  return { status: "unknown" as const, note: "That isn't one of this vault's swap orders." };
}
void hexToUtf8;
