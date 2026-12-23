// Owner side. Every function returns an UNSIGNED tx; owners sign offline and
// the witnesses are assembled with cosign.ts. The proposer's wallet (selected
// on `lucid`) pays fees and provides collateral; vault value never pays them.
import { Constr, Data, credentialToAddress, type Assets, type LucidEvolution, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { add, sub, withMinAda } from "./assets.js";
import { datumHashEvaluator } from "./evaluator.js";
import { treasuryUtxos, type AllowanceUtxo, type ConfigUtxo } from "./chain.js";
import { potsAt } from "./pots.js";
import {
  allowanceToData,
  configToData,
  mintRedeemer,
  potToData,
  spendRedeemer,
  type AllowanceDatum,
  type AppConfig,
  type AssetCap,
  type ConfigDatum,
  type Hex,
} from "./data.js";
import { toPlutusAddress } from "./address.js";
import { assertTestnetOutputs, bodyOf } from "./guards.js";
import { configChangeProblems, isValidConfig, wellFormedProblems } from "./limits.js";
import { allowanceName, makeVault, type Vault } from "./vault.js";
import { currentLogics, resolveLogicRef, withLogic } from "./logic.js";

const OWNER = spendRedeemer({ kind: "OwnerManage" });

function pureAdaUtxo(utxos: UTxO[]): UTxO {
  const u = utxos.find((x) => !x.scriptRef && Object.keys(x.assets).length === 1);
  if (!u) throw new Error("wallet needs a pure-ADA UTxO to use as a seed");
  return u;
}

/** The UTxO createWallet uses as its seed when given none: the wallet's id derives from it. */
export const walletSeed = async (lucid: LucidEvolution): Promise<UTxO> => pureAdaUtxo(await lucid.wallet().getUtxos());

function signers(b: ReturnType<LucidEvolution["newTx"]>, keys: string[]) {
  for (const k of new Set(keys)) b = b.addSignerKey(k);
  return b;
}

/**
 * Every owner tx carries a TTL so its fate is always decidable (after the TTL
 * the ledger guarantees it can never land; see idempotency.ts). It must leave
 * enough time for offline co-signing, and stay inside the network's horizon
 * (about 36 h on preprod, minutes on local devnets).
 */
let ownerTxTtlMs = 10 * 60_000;
/** How long an owner tx stays valid (setOwnerTxTtl). */
export const ownerTxTtl = () => ownerTxTtlMs;
export function setOwnerTxTtl(ms: number) {
  if (ms > MAX_OFFLINE_TTL_MS) throw new Error(`tx TTL ${ms} ms exceeds the ${MAX_OFFLINE_TTL_MS} ms maximum`);
  ownerTxTtlMs = ms;
}

/** Upper bound for any TTL: well inside preprod's ~36 h horizon. */
export const MAX_OFFLINE_TTL_MS = 24 * 3_600_000;

/**
 * TTL for a tx that several parties sign on their own machines (owner txs
 * built with `--out`, over-limit escalations). Long enough to collect
 * signatures on preprod; local devnets have a horizon of minutes.
 */
export function offlineTtlMs(network: string): number {
  return network === "Custom" ? 90_000 : 2 * 3_600_000;
}

/** What a builder may say about the shared logic: its reference copy, or `null` to carry it inline (absent: looked up). */
export type LogicOpts = { logicRef?: UTxO | null };

/**
 * Every tx that spends or mints for `logic.vault` runs the shared logic for it (its zero withdrawal,
 * the script by reference when the network has a copy). Txs that touch no current vault's script
 * (funding, parking, moving out of an older vault) pass no `logic`.
 */
async function finish(lucid: LucidEvolution, b: ReturnType<LucidEvolution["newTx"]>, logic?: { vault: Vault } & LogicOpts): Promise<TxSignBuilder> {
  if (logic) b = withLogic(b, logic.vault, "owner", await resolveLogicRef(lucid, "owner", logic.logicRef));
  // The provider's clock, not the wall clock (emulators and devnets run their own).
  const now = lucid.slotToUnixTime(lucid.currentSlot());
  const tx = await b.validTo(now + ownerTxTtlMs).complete();
  assertTestnetOutputs(bodyOf(tx));
  return tx;
}


/**
 * The creation tx. The reference script can't be parked in it: the script would ride twice (minting needs it
 * inline) and doesn't fit. Park it afterwards with `parkRefScript`.
 */
export const budgetDeposit = (lucid: LucidEvolution, vault: Vault, unit: string, datum: string): bigint =>
  withMinAda(lucid, vault.address, { [unit]: 1n }, datum).lovelace ?? 0n;

/** A new vault's config: it names this code's logics unless told otherwise, and starts with no switch waiting. */
const newConfig = (c: ConfigDatum): ConfigDatum => ({ ...c, logics: c.logics ?? currentLogics(), pending: undefined });

export async function createVault(
  lucid: LucidEvolution,
  start: ConfigDatum,
  opts: { fund?: bigint; signer?: string } & LogicOpts = {},
): Promise<{ tx: TxSignBuilder; vault: Vault }> {
  const init = newConfig(start);
  const problems = isValidConfig(init);
  if (problems.length) throw new Error(`invalid config: ${problems.join("; ")}`);
  const seed = pureAdaUtxo(await lucid.wallet().getUtxos());
  const vault = makeVault(lucid.config().network!, { txHash: seed.txHash, outputIndex: seed.outputIndex });
  const configDatum = configToData(init);
  const configAssets = withMinAda(lucid, vault.address, { [vault.configUnit]: 1n }, configDatum);
  let b = lucid
    .newTx()
    .collectFrom([seed])
    .mintAssets({ [vault.configUnit]: 1n }, mintRedeemer("InitConfig"))
    .attach.MintingPolicy(vault.script)
    .pay.ToContract(vault.address, { kind: "inline", value: configDatum }, configAssets);
  // The treasury: plain ADA at the vault address, like fundTreasury.
  if (opts.fund) b = b.pay.ToAddress(vault.address, { lovelace: opts.fund });
  // The app's server accepts a creation only from the signed-in owner's own key.
  if (opts.signer) b = b.addSignerKey(opts.signer);
  return { tx: await finish(lucid, b, { vault, logicRef: opts.logicRef }), vault };
}

const DAY = 86_400_000n;
const YEAR = 365n * DAY;

/**
 * One click: one tx and one owner signature make a vault with one owner, the 2-minute hold, no
 * trusted payees and no apps, plus its agent's allowance holding all of `fund` (cap = fund over a
 * year) and 5 ADA of collateral at the agent's key (posted, never spent: a held payment carries its own
 * release fee). The agent can pay at once; anyone it pays waits out the hold, so the owner can Undo. The reference script is parked afterwards (parkRefScript).
 */
export async function createWallet(
  lucid: LucidEvolution,
  o: { owner: string; agent: string; fund: bigint; now?: number; /** The budget's period (default a year). */ periodMs?: bigint; /** The seed (see walletSeed): lets the caller know the wallet before building. */ seed?: UTxO; /** Apps turned on for the wallet, and allowed to its agent. */ apps?: AppConfig[] } & LogicOpts,
): Promise<{ tx: TxSignBuilder; vault: Vault; allowanceUnit: string }> {
  if (o.owner === o.agent) throw new Error("agent key is the owner key (roles must be disjoint)");
  const network = lucid.config().network!;
  const config: ConfigDatum = {
    logics: currentLogics(), owners: [o.owner], threshold: 1n, paused: false,
    maxTxValidityMs: network === "Preprod" ? 600_000n : 120_000n,
    apps: o.apps ?? [], holdMs: 120_000n,
  };
  // An hour back: an agent's first spend has its lower bound at the (lagging) chain tip.
  const windowStart = BigInt(o.now ?? Date.now()) - 3_600_000n;
  const allowance: AllowanceDatum = {
    agent: o.agent, destinations: [], caps: [{ policy: "", name: "", windowCap: o.fund, txCap: o.fund }], spent: [0n],
    windowStart, periodMs: o.periodMs ?? YEAR, expiresAt: windowStart + 10n * YEAR, maxFee: 2_000_000n, apps: (o.apps ?? []).map((a) => a.name), reinvest: false,
  };
  const problems = [...isValidConfig(config), ...wellFormedProblems(allowance)];
  if (problems.length) throw new Error(`invalid wallet: ${problems.join("; ")}`);
  const seed = o.seed ?? (await walletSeed(lucid));
  if (Object.keys(seed.assets).length !== 1 || seed.scriptRef) throw new Error("the seed must be a pure-ADA UTxO");
  const vault = makeVault(network, { txHash: seed.txHash, outputIndex: seed.outputIndex });
  const allowanceUnit = vault.hash + allowanceName({ txHash: seed.txHash, outputIndex: seed.outputIndex });
  const configDatum = configToData(config);
  const allowanceData = allowanceToData(allowance);
  const b = lucid
    .newTx()
    .collectFrom([seed])
    .mintAssets({ [vault.configUnit]: 1n, [allowanceUnit]: 1n }, mintRedeemer("InitConfig"))
    .attach.MintingPolicy(vault.script)
    .pay.ToContract(vault.address, { kind: "inline", value: configDatum }, withMinAda(lucid, vault.address, { [vault.configUnit]: 1n }, configDatum))
    .pay.ToContract(vault.address, { kind: "inline", value: allowanceData }, withMinAda(lucid, vault.address, { lovelace: o.fund + budgetDeposit(lucid, vault, allowanceUnit, allowanceData), [allowanceUnit]: 1n }, allowanceData))
    .pay.ToAddress(credentialToAddress(network, { type: "Key", hash: o.agent }), { lovelace: 5_000_000n }) // its collateral: posted, never spent
    .addSignerKey(o.owner);
  return { tx: await finish(lucid, b, { vault, logicRef: o.logicRef }), vault, allowanceUnit };
}

/**
 * Park the vault's script as a reference script at an always-fail address, where nobody can remove it, so agent
 * spends and releases reference it instead of carrying it. Output 0 is the reference script: the vault id's second part.
 */
export async function parkRefScript(lucid: LucidEvolution, vault: Vault, holder: string): Promise<TxSignBuilder> {
  return finish(lucid, lucid.newTx().pay.ToAddressWithData(holder, undefined, { lovelace: 0n }, vault.script));
}

export async function updateConfig(
  lucid: LucidEvolution,
  vault: Vault,
  current: ConfigUtxo,
  next: ConfigDatum,
  ownerSigners: string[],
  opts: LogicOpts = {},
): Promise<TxSignBuilder> {
  const problems = [...isValidConfig(next), ...configChangeProblems(current.config, next, ownerSigners)];
  if (problems.length) throw new Error(`invalid config change: ${problems.join("; ")}`);
  const datum = configToData(next);
  return finish(lucid, 
    signers(
      lucid
        .newTx()
        .collectFrom([current.utxo], OWNER)
        .pay.ToContract(vault.address, { kind: "inline", value: datum }, current.utxo.assets)
        .attach.SpendingValidator(vault.script),
      ownerSigners,
    ),
    { vault, ...opts },
  );
}

export const pause = (l: LucidEvolution, v: Vault, c: ConfigUtxo, s: string[]) =>
  updateConfig(l, v, c, { ...c.config, paused: true }, s);
export const unpause = (l: LucidEvolution, v: Vault, c: ConfigUtxo, s: string[]) =>
  updateConfig(l, v, c, { ...c.config, paused: false }, s);
export const rotateOwners = (l: LucidEvolution, v: Vault, c: ConfigUtxo, owners: string[], threshold: bigint, s: string[]) =>
  updateConfig(l, v, c, { ...c.config, owners, threshold }, s);

/** Enable a DeFi app on the vault: its adapter and the owners' rules join the config. */
export async function enableApp(l: LucidEvolution, v: Vault, c: ConfigUtxo, app: AppConfig, s: string[]) {
  if (c.config.apps.some((a) => a.name === app.name)) throw new Error(`${app.name} is already enabled; change its settings instead`);
  return updateConfig(l, v, c, { ...c.config, apps: [...c.config.apps, app] }, s);
}

/** Replace an enabled app's entry (same name): new settings, or a new adapter version. */
export async function updateApp(l: LucidEvolution, v: Vault, c: ConfigUtxo, app: AppConfig, s: string[]) {
  if (!c.config.apps.some((a) => a.name === app.name)) throw new Error(`${app.name} isn't enabled`);
  return updateConfig(l, v, c, { ...c.config, apps: c.config.apps.map((a) => (a.name === app.name ? app : a)) }, s);
}

/** Disable an app. Agents granted it can no longer trade with it; orders already placed still settle or expire to the vault. */
export async function disableApp(l: LucidEvolution, v: Vault, c: ConfigUtxo, name: string, s: string[]) {
  if (!c.config.apps.some((a) => a.name === name)) throw new Error(`${name} isn't enabled`);
  return updateConfig(l, v, c, { ...c.config, apps: c.config.apps.filter((a) => a.name !== name) }, s);
}

export async function fundTreasury(lucid: LucidEvolution, vault: Vault, assets: Assets): Promise<TxSignBuilder> {
  return finish(lucid, lucid.newTx().pay.ToAddress(vault.address, assets));
}

/** Pay out of the treasury; leftover goes back to the treasury. */
export async function treasuryPay(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  from: UTxO[],
  payments: { to: string; assets: Assets }[],
  ownerSigners: string[],
  opts: LogicOpts = {},
): Promise<TxSignBuilder> {
  const total = add(...from.map((u) => u.assets));
  const paid = add(...payments.map((p) => p.assets));
  const leftover = sub(total, paid);
  if (Object.values(leftover).some((x) => x < 0n)) throw new Error("treasury inputs do not cover the payments");
  let b = lucid.newTx().collectFrom(from, OWNER).readFrom([config.utxo]).attach.SpendingValidator(vault.script);
  for (const p of payments) b = b.pay.ToAddress(p.to, p.assets);
  if (Object.keys(leftover).length) b = b.pay.ToAddress(vault.address, leftover);
  return finish(lucid, signers(b, ownerSigners), { vault, ...opts });
}


export const MIN_LEFT_IN_SAVINGS = 2_000_000n;

export async function withdrawSavings(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, to: string, lovelace: bigint | "all", ownerSigners: string[], opts: LogicOpts = {}): Promise<TxSignBuilder> {
  const savings = await treasuryUtxos(lucid, vault);
  if (!savings.length) throw new Error("savings are empty");
  if (lovelace === "all") {
    const from = savings.slice(0, MAX_TAKEN_OUT);
    return treasuryPay(lucid, vault, config, from, [{ to, assets: add(...from.map((u) => u.assets)) }], ownerSigners, opts);
  }
  const from: UTxO[] = [];
  let have = 0n;
  for (const u of [...savings].sort((a, b) => Number(b.assets.lovelace! - a.assets.lovelace!))) {
    if (have >= lovelace + MIN_LEFT_IN_SAVINGS || from.length === MAX_TAKEN_OUT) break;
    from.push(u);
    have += u.assets.lovelace!;
  }
  if (have < lovelace + MIN_LEFT_IN_SAVINGS) throw new Error(`leave at least ${MIN_LEFT_IN_SAVINGS / 1_000_000n} ADA in savings, or take it all`);
  return treasuryPay(lucid, vault, config, from, [{ to, assets: { lovelace } }], ownerSigners, opts);
}

export const MAX_TAKEN_OUT = 15;

export async function takeAllOut(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, to: string, ownerSigners: string[], opts: LogicOpts = {}): Promise<TxSignBuilder> {
  const all = await lucid.utxosAt(vault.address);
  const isBudget = (u: UTxO) => Object.keys(u.assets).some((k) => k.startsWith(vault.hash) && k !== vault.configUnit);
  const budgets = all.filter(isBudget);
  const names = budgets.flatMap((u) => Object.keys(u.assets).filter((k) => k.startsWith(vault.hash)).map((k) => k.slice(56)));
  const pots = new Map(potsAt(all, vault, names).map((p) => [p.utxo, potToData(p.allowance)]));
  const rest = all.filter((u) => !isBudget(u) && !((u.assets[vault.configUnit] ?? 0n) > 0n) && (!u.datumHash || u.datum || pots.has(u)));
  const taken = [...budgets, ...rest].slice(0, MAX_TAKEN_OUT).map((u) => (u.datumHash && !u.datum ? { ...u, datum: pots.get(u)! } : u));
  if (!taken.length) throw new Error("nothing left to take back");
  const total = add(...taken.map((u) => u.assets));
  const burned = Object.fromEntries(Object.keys(total).filter((k) => k.startsWith(vault.hash)).map((k) => [k, -total[k]!]));
  let b = lucid.newTx().collectFrom(taken, OWNER).readFrom([config.utxo]).attach.SpendingValidator(vault.script).pay.ToAddress(to, add(total, burned));
  if (Object.keys(burned).length) b = b.mintAssets(burned, mintRedeemer("ManageAllowances"));
  const tx = withLogic(signers(b, ownerSigners), vault, "owner", await resolveLogicRef(lucid, "owner", opts.logicRef)).validTo(lucid.slotToUnixTime(lucid.currentSlot()) + ownerTxTtlMs);
  const built = await tx.complete(taken.some((u) => u.datumHash) ? { evaluator: datumHashEvaluator } : {});
  assertTestnetOutputs(bodyOf(built));
  return built;
}

export type Grant = {
  agent: string;
  destinations: string[]; // bech32, exact (stake part included)
  caps: AssetCap[];
  periodMs: bigint;
  windowStart: bigint;
  expiresAt: bigint;
  maxFee: bigint;
  fund: Assets;
  /** Names of the vault's enabled apps this agent may trade with. */
  apps?: string[];
  /** What its swaps earn comes back to it, as pots it absorbs, instead of going to the treasury. */
  reinvest?: boolean;
};

export function grantDatum(g: Grant, network?: Parameters<typeof toPlutusAddress>[1]): AllowanceDatum {
  return {
    agent: g.agent,
    destinations: g.destinations.map((d) => toPlutusAddress(d, network)),
    caps: g.caps,
    spent: g.caps.map(() => 0n),
    windowStart: g.windowStart,
    periodMs: g.periodMs,
    expiresAt: g.expiresAt,
    maxFee: g.maxFee,
    apps: g.apps ?? [],
    reinvest: g.reinvest ?? false,
  };
}

export async function grantAllowance(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  g: Grant,
  ownerSigners: string[],
  opts: { fromTreasury?: UTxO[]; agentCollateral?: bigint } & LogicOpts = {},
): Promise<{ tx: TxSignBuilder; unit: string }> {
  const datum = grantDatum(g, vault.network);
  const problems = wellFormedProblems(datum);
  if (problems.length) throw new Error(`invalid allowance: ${problems.join("; ")}`);
  if (config.config.owners.includes(g.agent)) throw new Error("agent key is an owner key (roles must be disjoint)");
  const seed = pureAdaUtxo(await lucid.wallet().getUtxos());
  const unit = vault.hash + allowanceName({ txHash: seed.txHash, outputIndex: seed.outputIndex });
  const d = allowanceToData(datum);
  const fundWithDeposit = add(g.fund, { lovelace: budgetDeposit(lucid, vault, unit, d) });
  const value = withMinAda(lucid, vault.address, add(fundWithDeposit, { [unit]: 1n }), d);

  let b = lucid
    .newTx()
    .collectFrom([seed])
    .readFrom([config.utxo])
    .mintAssets({ [unit]: 1n }, mintRedeemer("ManageAllowances"))
    .attach.MintingPolicy(vault.script)
    .pay.ToContract(vault.address, { kind: "inline", value: d }, value);
  if (opts.fromTreasury?.length) {
    const total = add(...opts.fromTreasury.map((u) => u.assets));
    const leftover = sub(total, sub(value, { [unit]: 1n }));
    if (Object.values(leftover).some((x) => x < 0n)) throw new Error("treasury inputs do not cover the grant");
    b = b.collectFrom(opts.fromTreasury, OWNER);
    if (Object.keys(leftover).length) b = b.pay.ToAddress(vault.address, leftover);
  }
  // A new agent's key has no ADA; the ledger needs a plain-ADA UTxO there as collateral for its spends.
  if (opts.agentCollateral) b = b.pay.ToAddress(credentialToAddress(lucid.config().network!, { type: "Key", hash: g.agent }), { lovelace: opts.agentCollateral });
  return { tx: await finish(lucid, signers(b, ownerSigners), { vault, logicRef: opts.logicRef }), unit };
}

/** Replace an allowance's datum (and optionally add funds). Token stays. */
export async function editAllowance(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  allowance: { utxo: UTxO },
  next: AllowanceDatum,
  ownerSigners: string[],
  topUp: Assets = {},
  opts: LogicOpts = {},
): Promise<TxSignBuilder> {
  const problems = wellFormedProblems(next);
  if (problems.length) throw new Error(`invalid allowance: ${problems.join("; ")}`);
  const d = allowanceToData(next);
  return finish(lucid, 
    signers(
      lucid
        .newTx()
        .collectFrom([allowance.utxo], OWNER)
        .readFrom([config.utxo])
        .attach.SpendingValidator(vault.script)
        .pay.ToContract(vault.address, { kind: "inline", value: d }, add(allowance.utxo.assets, topUp)),
      ownerSigners,
    ),
    { vault, ...opts },
  );
}

/**
 * Revoke and reclaim: burn the token, return the funds to the treasury. Never decodes the datum, so it works on a
 * corrupted allowance.
 */
export async function revokeAllowance(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  allowance: { utxo: UTxO; unit: string },
  ownerSigners: string[],
  opts: LogicOpts = {},
): Promise<TxSignBuilder> {
  const rest = sub(allowance.utxo.assets, { [allowance.unit]: 1n });
  return finish(lucid, 
    signers(
      lucid
        .newTx()
        .collectFrom([allowance.utxo], OWNER)
        .readFrom([config.utxo])
        .mintAssets({ [allowance.unit]: -1n }, mintRedeemer("ManageAllowances"))
        .attach.SpendingValidator(vault.script)
        .pay.ToAddress(vault.address, rest),
      ownerSigners,
    ),
    { vault, ...opts },
  );
}

/**
 * Move everything an older vault (version 1, 2 or 3) holds into a current vault with the same owners
 * and threshold: its treasury and every agent budget (each allowance token is burned). Signed by the old
 * vault's owners at its threshold. Only the old config stays behind (its token can't leave or be burned),
 * with the ADA it holds. Never decodes the old datums.
 */
export async function moveToCurrentVault(
  lucid: LucidEvolution,
  from: Vault,
  to: Vault,
  toConfig: ConfigDatum,
  ownerSigners: string[],
): Promise<TxSignBuilder> {
  if (from.hash === to.hash) throw new Error("that's the same vault");
  const utxos = await lucid.utxosAt(from.address);
  const config = utxos.find((u) => (u.assets[from.configUnit] ?? 0n) > 0n);
  if (!config?.datum) throw new Error("the old vault's config isn't on chain");
  const old = legacyConfigOf(config.datum);
  const sameOwners = [...old.owners].sort().join() === [...toConfig.owners].sort().join();
  if (!sameOwners || old.threshold !== toConfig.threshold) throw new Error("the new vault must have the same owners and threshold");
  const moving = utxos.filter((u) => u !== config);
  if (!moving.length) throw new Error("nothing left to move");
  const total = add(...moving.map((u) => u.assets));
  const tokens = Object.keys(total).filter((u) => u.startsWith(from.hash));
  if (tokens.some((u) => u === from.configUnit || total[u] !== 1n)) throw new Error("the old vault holds an unexpected vault token");
  const burn = Object.fromEntries(tokens.map((u) => [u, -1n]));
  let b = lucid
    .newTx()
    .collectFrom(moving, OWNER)
    .readFrom([config])
    .pay.ToAddress(to.address, sub(total, Object.fromEntries(tokens.map((u) => [u, 1n]))));
  if (tokens.length) b = b.mintAssets(burn, mintRedeemer("ManageAllowances"));
  // Inline, never by reference: the app's server files a proposal under the vault whose script it carries.
  b = b.attach.SpendingValidator(from.script);
  return finish(lucid, signers(b, ownerSigners));
}

/** An older vault's config: v1 (four fields, no apps), v2 (five, no hold) or v3 (six). Owners and threshold come first in all. */
function legacyConfigOf(cbor: string): { owners: string[]; threshold: bigint } {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length < 4 || c.fields.length > 6) throw new Error("not an older vault's config");
  return { owners: c.fields[0] as string[], threshold: c.fields[1] as bigint };
}

/**
 * Sweep pots into the treasury, at the owners' threshold: forged pots, or pots a revoked or non-reinvesting
 * budget can no longer take. Their value ends as plain treasury at the vault. Each pot goes with the allowance
 * name it carries (a datum-hash pot needs its preimage to be spent).
 */
export async function sweepPots(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, pots: { utxo: UTxO; allowance: string }[], signerKeys: string[], o: LogicOpts = {}): Promise<TxSignBuilder> {
  const total = add(...pots.map((p) => p.utxo.assets));
  const withDatum = pots.map((p) => (p.utxo.datumHash && !p.utxo.datum ? { ...p.utxo, datum: potToData(p.allowance) } : p.utxo));
  const b = lucid
    .newTx()
    .collectFrom(withDatum, OWNER)
    .readFrom([config.utxo])
    .attach.SpendingValidator(vault.script)
    .pay.ToAddress(vault.address, total);
  return withLogic(signers(b, signerKeys), vault, "owner", await resolveLogicRef(lucid, "owner", o.logicRef)).validTo(Date.now() + offlineTtlMs(lucid.config().network!)).complete({ evaluator: datumHashEvaluator });
}

export type { AllowanceUtxo };
