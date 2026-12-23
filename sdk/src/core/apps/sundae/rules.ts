// Off-chain mirror of the SundaeSwap adapter (place.ak, cancel.ak). The chain decides; this refuses a doomed order
// or cancel early with a readable reason.
import { Data } from "@lucid-evolution/lucid";
import { addressToData, type AllowanceDatum, type ConfigDatum, type Hex, type PlutusAddress } from "../../data.js";
import { ownerToData, settingsFromData, type SundaeOrder, type SundaePool, type SundaeSettings } from "./data.js";
import { fairFor, floorOk } from "./quote.js";

export const MAX_POOLS = 8;
export const MAX_ORDERS = 3;
export const MAX_SLIPPAGE_BPS = 2000n;

// Compared as Plutus data, as the adapter does.
const sameAddress = (a: PlutusAddress, b: PlutusAddress) => Data.to(addressToData(a)) === Data.to(addressToData(b));
const sameOwner = (a: SundaeOrder["owner"], b: SundaeOrder["owner"]) => Data.to(ownerToData(a)) === Data.to(ownerToData(b));
const unitOf = (a: { policy: string; name: string }) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/** The vault's SundaeSwap settings for this adapter, if enabled and readable. */
export function sundaeSettings(config: ConfigDatum, adapter: string): SundaeSettings | undefined {
  const app = config.apps.find((a) => a.adapter === adapter);
  if (!app) return undefined;
  try {
    return settingsFromData(app.settings);
  } catch {
    return undefined;
  }
}

/** Whether the owners allow this pool (either way, it must be a genuine SundaeSwap pool). */
export const poolAllowed = (s: SundaeSettings, ident: string) => s.pools === "any" || s.pools.includes(ident);

/** The two bounds owners can't set past (place.ak `valid_settings`). */
export const settingsInRange = (s: SundaeSettings) => (s.pools === "any" || s.pools.length <= MAX_POOLS) && s.maxSlippageBps <= MAX_SLIPPAGE_BPS;

export type PlacedLeg = {
  order: SundaeOrder;
  value: Record<string, bigint>;
  /** The live pool the floor is read from, and its UTxO's value. */
  pool: SundaePool;
  poolValue: Record<string, bigint>;
};

export function placeProblems(t: {
  config: ConfigDatum;
  allowance: AllowanceDatum;
  adapter: string;
  /** The deployment's order script hash (the adapter is compiled for it). */
  orderScript: string;
  vault: PlutusAddress;
  /** The tx's upper validity bound (POSIX ms, exclusive, as the script sees it). */
  upper: bigint;
  orders: PlacedLeg[];
  /** A reinvesting allowance's name: every order's destination must be its pot. */
  pot?: string;
}): string[] {
  const app = t.config.apps.find((a) => a.adapter === t.adapter);
  if (!app) return ["SundaeSwap isn't enabled on this vault"];
  if (!t.allowance.apps.includes(app.name)) return ["this agent isn't allowed to use SundaeSwap"];
  if (app.orderScript !== t.orderScript) return ["the vault's SundaeSwap entry names another order script"];
  const s = sundaeSettings(t.config, t.adapter);
  if (!s) return ["the vault's SundaeSwap settings are unreadable"];
  if (!settingsInRange(s)) return ["the vault's SundaeSwap settings are out of range"];
  if (t.orders.length < 1 || t.orders.length > MAX_ORDERS) return [`a trade places 1 to ${MAX_ORDERS} SundaeSwap orders`];
  const owner = { adapter: t.adapter, owners: t.config.owners, threshold: t.config.threshold };
  const p = new Set<string>();
  for (const { order: o, value, pool, poolValue } of t.orders) {
    if (!sameOwner(o.owner, owner)) p.add("the order's owner isn't the adapter or the vault's owners at their threshold");
    if (!sameAddress(o.destination, t.vault)) p.add("the order doesn't pay the vault");
    if ((o.pot ?? undefined) !== (t.pot ?? undefined)) p.add("the order's proceeds don't return to this budget");
    // A reinvesting budget must be able to take back what it buys: a pot of an uncapped token could never be absorbed.
    if (t.pot && o.minReceived.policy !== "" && !t.allowance.caps.some((c) => c.policy === o.minReceived.policy && c.name === o.minReceived.name)) p.add("this budget has no limit for the token it would buy, so it couldn't sell it or bring it back");
    if (o.offer.amount <= 0n) p.add("the swap amount must be positive");
    if (!poolAllowed(s, o.poolIdent)) p.add("that pool isn't allowed");
    if (o.maxProtocolFee < 0n || o.maxProtocolFee > s.maxProtocolFee) p.add(`protocol fee over the vault's ${s.maxProtocolFee} lovelace`);
    if (o.agent !== t.allowance.agent) p.add("the order names another agent");
    if (o.deadline <= t.upper) p.add("the order's deadline has already passed");
    if (o.deadline > t.upper + s.maxOrderTtlMs) p.add("the order lives longer than the vault allows");
    if (pool.identifier !== o.poolIdent) p.add("the pool data doesn't belong to the order's pool");
    const give = unitOf(o.offer);
    const take = unitOf(o.minReceived);
    const [a, b] = [unitOf(pool.assetA), unitOf(pool.assetB)];
    const giveA = give === a && take === b;
    if (!giveA && !(give === b && take === a)) {
      p.add("the order's two assets aren't the pool's pair");
      continue;
    }
    if (Object.entries(value).some(([u, q]) => q !== 0n && u !== "lovelace" && u !== give)) p.add("the order carries a token other than the one it sells");
    if ((value[give] ?? 0n) < o.offer.amount) p.add("the order holds less than it offers");
    if ((value.lovelace ?? 0n) < o.maxProtocolFee + (give === "lovelace" ? o.offer.amount : 0n)) p.add("the order's ADA doesn't cover its offer and protocol fee");
    if (!floorOk(o.minReceived.amount, fairFor(pool, poolValue, giveA, o.offer.amount), s.maxSlippageBps)) p.add("the minimum received is below the vault's price floor");
  }
  return [...p];
}

/** Mirror of cancel.ak for the orders of ours a tx spends. */
export function cancelProblems(t: {
  orders: { order: SundaeOrder; value: Record<string, bigint> }[];
  /** The tx's finite lower validity bound as the script sees it (POSIX ms), if any. */
  lower?: bigint;
  signers: Hex[];
  /** What reaches the orders' destination with their own datum. */
  refunded: Record<string, bigint>;
}): string[] {
  if (!t.orders.length) return ["no SundaeSwap order of ours to cancel"];
  const home = t.orders[0]!.order.destination;
  const p = new Set<string>();
  const owed: Record<string, bigint> = {};
  for (const { order: o, value } of t.orders) {
    if (!sameAddress(o.destination, home) || o.pot !== t.orders[0]!.order.pot) p.add("one cancel refunds one vault's orders, to one destination");
    const expired = t.lower !== undefined && t.lower > o.deadline;
    if (!expired && !t.signers.includes(o.agent)) p.add("before its deadline only the order's own agent may cancel it");
    for (const [u, q] of Object.entries(value)) owed[u] = (owed[u] ?? 0n) + q;
  }
  if (Object.entries(owed).some(([u, q]) => (t.refunded[u] ?? 0n) < q)) p.add("the refund doesn't return every order in full");
  return [...p];
}
