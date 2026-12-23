// Builds a Minswap swap from the allowance, unsigned (`AgentTrade` plus the adapter's withdraw-zero). Everything that
// leaves the allowance counts against the caps. Proceeds go to the treasury, or to the allowance's pot when it reinvests.
import { Data, type Assets, type UTxO } from "@lucid-evolution/lucid";
import { makeIntent, validity, type BuiltSpend, type SpendRequest } from "../../agent.js";
import { toPlutusAddress } from "../../address.js";
import { LimitError } from "../../limits.js";
import { buildTradeTx } from "../agent-trade.js";
import { appFor } from "../catalogue.js";
import { minswapAdapter } from "./adapter.js";
import { orderDatumToData, poolDatumFromData, type MinswapOrder, type MinswapPool } from "./data.js";
import { potDatumHash } from "../../data.js";
import { amountOut, lpNameOf, minimumFor } from "./quote.js";
import { minswapSettings, poolAllowed, tradeProblems } from "./rules.js";

/** What Minswap's batchers expect to hold back for the order output, returned with the proceeds. */
export const ORDER_DEPOSIT = 2_000_000n;
const POOL_AUTH = "4d5350";

export type TradeRequest = Omit<SpendRequest, "payments"> & {
  /** The pool's LP asset name (hex): one the vault allows, or any genuine pool if it allows any. */
  pool: string;
  amountIn: bigint;
  /** True: sell the pool's asset A (ADA for ADA pools) for asset B. */
  aToB: boolean;
  /** The adapter's published reference script; attached inline if absent. */
  adapterRef?: UTxO;
  /** Adversarial tests only (with skipPreflight): change the order to prove the chain refuses it. */
  tamper?: (o: MinswapOrder) => MinswapOrder;
};

export type BuiltTrade = BuiltSpend & { order: MinswapOrder; orderValue: Assets; fair: bigint };

/** The live pool for an LP asset: the UTxO at Minswap's pool address holding the pool token and that LP. */
export async function findPool(req: Pick<TradeRequest, "lucid">, lpName: string): Promise<{ utxo: UTxO; pool: MinswapPool }> {
  const found = appFor("minswap", req.lucid.config().network!);
  if (!found) throw new Error("Minswap isn't deployed on this network");
  const { lpPolicy } = found.network.deployment;
  // Holding the pool token and the LP isn't enough: another pool can hold this LP as a reserve.
  // The genuine pool's own two assets derive the LP name (as the adapter checks).
  for (const utxo of await req.lucid.utxosAtWithUnit(found.network.poolAddress, lpPolicy + lpName)) {
    if (utxo.assets[lpPolicy + POOL_AUTH] !== 1n || !utxo.datum) continue;
    try {
      const pool = poolDatumFromData(utxo.datum);
      if (lpNameOf(pool) === lpName) return { utxo, pool };
    } catch {
      // not a pool datum: not our pool
    }
  }
  throw new LimitError("APP", "that pool doesn't exist on Minswap");
}

export async function buildAgentTrade(req: TradeRequest): Promise<BuiltTrade> {
  const { lucid, vault, allowance, config, collateral } = req;
  const network = lucid.config().network!;
  const found = appFor("minswap", network);
  if (!found) throw new LimitError("APP", `Minswap isn't available on ${network}`);
  const adapter = minswapAdapter(network);
  const settings = minswapSettings(config.config, adapter.hash);
  if (!settings) throw new LimitError("APP", "Minswap isn't enabled on this vault (the owners can enable it under Apps)");
  const app = config.config.apps.find((a) => a.adapter === adapter.hash)!;
  if (!allowance.datum.apps.includes(app.name)) throw new LimitError("APP", "this agent isn't allowed to use Minswap (the owners can allow it in its budget)");
  if (!poolAllowed(settings, req.pool)) throw new LimitError("APP", "that pool isn't one the vault allows");
  if (req.amountIn <= 0n) throw new LimitError("APP", "the swap amount must be positive");

  const { utxo: poolUtxo, pool } = await findPool(req, req.pool);
  const v = validity(req);
  const [assetIn, rIn, rOut, feeNum] = req.aToB ? [pool.assetA, pool.reserveA, pool.reserveB, pool.feeA] : [pool.assetB, pool.reserveB, pool.reserveA, pool.feeB];
  const fair = amountOut(rIn, rOut, req.amountIn, feeNum);
  const vaultHome = toPlutusAddress(vault.address);
  const potHash = allowance.datum.reinvest ? potDatumHash(allowance.unit.slice(56)) : undefined;
  const honest: MinswapOrder = {
    adapter: adapter.hash,
    receiver: vaultHome,
    lp: { policy: found.network.deployment.lpPolicy, name: req.pool },
    aToB: req.aToB,
    amount: req.amountIn,
    minimumReceive: minimumFor(fair, settings.maxSlippageBps),
    maxBatcherFee: settings.maxBatcherFee,
    // The script sees the tx's exclusive upper bound (v.upper + 1).
    expiry: v.upper + 1n + settings.maxOrderTtlMs,
    tip: settings.maxCancelTip,
    ...(potHash ? { potHash } : {}),
  };
  const order = req.tamper ? req.tamper(honest) : honest;
  const unitIn = assetIn.policy === "" ? "lovelace" : assetIn.policy + assetIn.name;
  const lovelace = order.maxBatcherFee + ORDER_DEPOSIT + order.tip + (unitIn === "lovelace" ? req.amountIn : 0n);
  const orderValue: Assets = unitIn === "lovelace" ? { lovelace } : { lovelace, [unitIn]: req.amountIn };
  const problems = tradeProblems({
    config: config.config, allowance: allowance.datum, adapter: adapter.hash, lpPolicy: found.network.deployment.lpPolicy,
    vault: vaultHome, upper: v.upper + 1n, order, pool, orderValue, ...(potHash ? { potHash } : {}),
  });
  if (problems.length && !req.skipPreflight) throw new LimitError("APP", problems.join("; "));

  const intent = makeIntent(req, "agent_trade", [{ to: found.network.orderAddress, assets: orderValue }]);
  intent.trade = { app: "minswap", pool: req.pool, amount_in: req.amountIn.toString(), minimum_receive: order.minimumReceive.toString() };
  const built = await buildTradeTx(req, {
    adapter, redeemer: Data.void(), intent, v, refs: [config.utxo, poolUtxo],
    orders: [{ address: found.network.orderAddress, datum: orderDatumToData(order), value: orderValue }],
  });
  return { tx: built.tx, fee: built.fee, next: built.next, intent, validity: { lower: v.lower, upper: v.upper }, held: [], order, orderValue, fair };
}
