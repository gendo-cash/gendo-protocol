// Off-chain mirror of the Minswap adapter (place.ak) and `agent_trade` routing for one order. The chain
// decides; this refuses a doomed trade early with a readable reason.
import type { AllowanceDatum, ConfigDatum, PlutusAddress } from "../../data.js";
import { settingsFromData, type MinswapOrder, type MinswapPool, type MinswapSettings } from "./data.js";
import { amountOut, floorOk, lpNameOf } from "./quote.js";

export const MAX_POOLS = 8;
export const MAX_ORDERS = 3;
export const MAX_SLIPPAGE_BPS = 2000n;

const sameAddress = (a: PlutusAddress, b: PlutusAddress) => JSON.stringify(a) === JSON.stringify(b);

/** The vault's Minswap settings for this adapter, if enabled and readable. */
export function minswapSettings(config: ConfigDatum, adapter: string): MinswapSettings | undefined {
  const app = config.apps.find((a) => a.adapter === adapter);
  if (!app) return undefined;
  try {
    return settingsFromData(app.settings);
  } catch {
    return undefined;
  }
}

/** Whether the owners allow this pool (either way, it must be a genuine Minswap pool). */
export const poolAllowed = (s: MinswapSettings, lpName: string) => s.pools === "any" || s.pools.includes(lpName);

export function tradeProblems(t: {
  config: ConfigDatum;
  allowance: AllowanceDatum;
  adapter: string;
  lpPolicy: string;
  vault: PlutusAddress;
  /** The tx's upper validity bound (POSIX ms, exclusive, as the script sees it). */
  upper: bigint;
  order: MinswapOrder;
  pool: MinswapPool;
  orderValue: Record<string, bigint>;
  /** A reinvesting allowance's pot hash: the order must name it. Absent: no receiver datum. */
  potHash?: string;
}): string[] {
  const p: string[] = [];
  const app = t.config.apps.find((a) => a.adapter === t.adapter);
  if (!app) return ["Minswap isn't enabled on this vault"];
  if (!t.allowance.apps.includes(app.name)) return ["this agent isn't allowed to use Minswap"];
  const s = minswapSettings(t.config, t.adapter);
  if (!s) return ["the vault's Minswap settings are unreadable"];
  if ((s.pools !== "any" && s.pools.length > MAX_POOLS) || s.maxSlippageBps > MAX_SLIPPAGE_BPS) return ["the vault's Minswap settings are out of range"];
  const o = t.order;
  if (o.adapter !== t.adapter) p.push("the order's canceller isn't the adapter");
  if (!sameAddress(o.receiver, t.vault)) p.push("the order doesn't pay the vault");
  if (o.potHash !== t.potHash) p.push("the order's proceeds don't return to this budget");
  // A reinvesting budget must be able to take back what it buys: a pot of an uncapped token could never be absorbed.
  if (t.potHash) {
    const bought = o.aToB ? t.pool.assetB : t.pool.assetA;
    if (bought.policy !== "" && !t.allowance.caps.some((c) => c.policy === bought.policy && c.name === bought.name)) p.push("this budget has no limit for the token it would buy, so it couldn't sell it or bring it back");
  }
  if (o.amount <= 0n) p.push("the swap amount must be positive");
  if (o.lp.policy !== t.lpPolicy || !poolAllowed(s, o.lp.name)) p.push("that pool isn't allowed");
  // The floor is read from this pool: its own assets must derive the order's LP name (else it's another pool).
  if (lpNameOf(t.pool) !== o.lp.name) p.push("the pool data doesn't belong to the order's pool");
  if (o.maxBatcherFee < 0n || o.maxBatcherFee > s.maxBatcherFee) p.push(`batcher fee over the vault's ${s.maxBatcherFee} lovelace`);
  if (o.expiry > t.upper + s.maxOrderTtlMs) p.push("the order lives longer than the vault allows");
  if (o.tip < 0n || o.tip > s.maxCancelTip) p.push("the cancel tip is over the vault's limit");
  const [assetIn, rIn, rOut, fee] = o.aToB ? [t.pool.assetA, t.pool.reserveA, t.pool.reserveB, t.pool.feeA] : [t.pool.assetB, t.pool.reserveB, t.pool.reserveA, t.pool.feeB];
  const unitIn = assetIn.policy === "" ? "lovelace" : assetIn.policy + assetIn.name;
  if (Object.entries(t.orderValue).some(([u, q]) => q !== 0n && u !== "lovelace" && u !== unitIn)) p.push("the order carries a token other than the one it sells");
  if (!floorOk(o.minimumReceive, amountOut(rIn, rOut, o.amount, fee), s.maxSlippageBps)) p.push("the minimum received is below the vault's price floor");
  return p;
}
