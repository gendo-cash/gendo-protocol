// SundaeSwap V3's swap quote and the adapter's price floor, mirroring
// onchain/lib/apps/sundae/math.ak and place.ak exactly (integer arithmetic).
import type { SundaePool } from "./data.js";

export { floorOk, minimumFor } from "../minswap/quote.js";

/** sundae-contracts `swap_takes`: what `give` buys from a pool, after the fee for that direction. */
export function swapTakes(give: bigint, giveReserve: bigint, takeReserve: bigint, feePer10k: bigint): bigint {
  const difference = 10_000n - feePer10k;
  return (takeReserve * difference * give) / (giveReserve * 10_000n + give * difference);
}

const unitOf = (a: { policy: string; name: string }) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/** The pool's reserves as Sundae reads them: an ADA asset A excludes the protocol fees the pool UTxO holds. */
export function poolReserves(pool: SundaePool, poolValue: Record<string, bigint>): { a: bigint; b: bigint } {
  const a = (poolValue[unitOf(pool.assetA)] ?? 0n) - (pool.assetA.policy === "" ? pool.protocolFees : 0n);
  return { a, b: poolValue[unitOf(pool.assetB)] ?? 0n };
}

/** The fair amount out for `amount` of asset A (`giveA`) or B: bid fee giving A, ask fee giving B. */
export function fairFor(pool: SundaePool, poolValue: Record<string, bigint>, giveA: boolean, amount: bigint): bigint {
  const r = poolReserves(pool, poolValue);
  return giveA ? swapTakes(amount, r.a, r.b, pool.bidFee) : swapTakes(amount, r.b, r.a, pool.askFee);
}
