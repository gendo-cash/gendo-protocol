// Builds a SundaeSwap trade of 1 to 3 orders from the allowance, unsigned, through the shared agent-trade builder.
// Everything that leaves the allowance counts against the caps. Proceeds go to the treasury, or to the allowance's
// pot when it reinvests.
import type { Assets, LucidEvolution, UTxO } from "@lucid-evolution/lucid";
import { getAddressDetails } from "@lucid-evolution/lucid";
import { add } from "../../assets.js";
import { makeIntent, validity, type BuiltSpend, type SpendRequest } from "../../agent.js";
import { toPlutusAddress } from "../../address.js";
import { LimitError } from "../../limits.js";
import { buildTradeTx } from "../agent-trade.js";
import { sundaeAdapter, sundaeFor } from "./adapter.js";
import { PLACE, orderDatumToData, poolDatumFromData, type SundaeOrder, type SundaePool } from "./data.js";
import { fairFor, minimumFor } from "./quote.js";
import { MAX_ORDERS, placeProblems, poolAllowed, sundaeSettings } from "./rules.js";

/** Lovelace each order carries besides its offer and protocol fee; scoopers return it with the proceeds. */
export const ORDER_DEPOSIT = 2_000_000n;
/** CIP-68 (222) prefix of a pool NFT's name; the rest is the pool ident. */
export const POOL_NFT_PREFIX = "000de140";

export type SundaeLeg = {
  /** The pool's ident (hex): one the vault allows, or any genuine pool if it allows any. */
  pool: string;
  amountIn: bigint;
  /** True: sell the pool's asset A (ADA for ADA pools) for asset B. */
  aToB: boolean;
};

export type SundaeTradeRequest = Omit<SpendRequest, "payments"> & SundaeLeg & {
  /** 1 to 3 orders in one tx; when given, these replace the single `pool`/`amountIn`/`aToB`. */
  legs?: SundaeLeg[];
  /** The adapter's published reference script; attached inline if absent. */
  adapterRef?: UTxO;
  /** Adversarial tests only (with skipPreflight): change an order to prove the chain refuses it. */
  tamper?: (o: SundaeOrder, i: number) => SundaeOrder;
};

export type BuiltSundaeTrade = BuiltSpend & {
  /** The first order, in the shape every app reports. */
  order: { minimumReceive: bigint; expiry: bigint };
  orders: SundaeOrder[];
  orderValues: Assets[];
  /** All the orders' value together. */
  orderValue: Assets;
  /** The first order's fair amount out at the pool's current price. */
  fair: bigint;
};

const unitOf = (a: { policy: string; name: string }) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/** The live pool for an ident: the UTxO at SundaeSwap's pool script holding its one NFT, whose datum names it. */
export async function findPool(lucid: LucidEvolution, ident: string): Promise<{ utxo: UTxO; pool: SundaePool }> {
  const found = sundaeFor(lucid.config().network!);
  if (!found) throw new Error("SundaeSwap isn't deployed on this network");
  const { poolScript, poolPolicy } = found.network.deployment;
  const nft = poolPolicy + POOL_NFT_PREFIX + ident;
  const utxo = /^[0-9a-f]{56}$/.test(ident) ? await lucid.utxoByUnit(nft).catch(() => undefined) : undefined;
  if (utxo && utxo.datum && utxo.assets[nft] === 1n && getAddressDetails(utxo.address).paymentCredential?.hash === poolScript) {
    try {
      const pool = poolDatumFromData(utxo.datum);
      if (pool.identifier === ident) return { utxo, pool };
    } catch {
      // not a pool datum: not our pool
    }
  }
  throw new LimitError("APP", "that pool doesn't exist on SundaeSwap");
}

export async function buildAgentTrade(req: SundaeTradeRequest): Promise<BuiltSundaeTrade> {
  const { lucid, vault, allowance, config } = req;
  const network = lucid.config().network!;
  const found = sundaeFor(network);
  if (!found) throw new LimitError("APP", `SundaeSwap isn't available on ${network}`);
  const adapter = sundaeAdapter(network);
  const settings = sundaeSettings(config.config, adapter.hash);
  if (!settings) throw new LimitError("APP", "SundaeSwap isn't enabled on this vault (the owners can enable it under Apps)");
  const app = config.config.apps.find((a) => a.adapter === adapter.hash)!;
  if (!allowance.datum.apps.includes(app.name)) throw new LimitError("APP", "this agent isn't allowed to use SundaeSwap (the owners can allow it in its budget)");
  const legs = req.legs ?? [{ pool: req.pool, amountIn: req.amountIn, aToB: req.aToB }];
  if (legs.length < 1 || legs.length > MAX_ORDERS) throw new LimitError("APP", `a trade places 1 to ${MAX_ORDERS} SundaeSwap orders`);
  for (const l of legs) {
    if (!poolAllowed(settings, l.pool)) throw new LimitError("APP", "that pool isn't one the vault allows");
    if (l.amountIn <= 0n) throw new LimitError("APP", "the swap amount must be positive");
  }

  const pools = new Map<string, Awaited<ReturnType<typeof findPool>>>();
  for (const l of legs) if (!pools.has(l.pool)) pools.set(l.pool, await findPool(lucid, l.pool));
  const v = validity(req);
  const destination = toPlutusAddress(vault.address);
  const pot = allowance.datum.reinvest ? allowance.unit.slice(56) : undefined;
  const owner = { adapter: adapter.hash, owners: config.config.owners, threshold: config.config.threshold };
  const fairs: bigint[] = [];
  const orders = legs.map((l, i) => {
    const { utxo, pool } = pools.get(l.pool)!;
    const [give, take] = l.aToB ? [pool.assetA, pool.assetB] : [pool.assetB, pool.assetA];
    const fair = fairFor(pool, utxo.assets, l.aToB, l.amountIn);
    fairs.push(fair);
    const honest: SundaeOrder = {
      poolIdent: l.pool,
      owner,
      maxProtocolFee: settings.maxProtocolFee,
      destination,
      offer: { ...give, amount: l.amountIn },
      minReceived: { ...take, amount: minimumFor(fair, settings.maxSlippageBps) },
      // The script sees the tx's exclusive upper bound (v.upper + 1).
      deadline: v.upper + 1n + settings.maxOrderTtlMs,
      agent: allowance.datum.agent,
      ...(pot ? { pot } : {}),
    };
    return req.tamper ? req.tamper(honest, i) : honest;
  });
  const orderValues: Assets[] = orders.map((o) => {
    const unitIn = unitOf(o.offer);
    const lovelace = o.maxProtocolFee + ORDER_DEPOSIT + (unitIn === "lovelace" ? o.offer.amount : 0n);
    return unitIn === "lovelace" ? { lovelace } : { lovelace, [unitIn]: o.offer.amount };
  });
  const problems = placeProblems({
    config: config.config, allowance: allowance.datum, adapter: adapter.hash, orderScript: found.network.deployment.orderScript,
    vault: destination, upper: v.upper + 1n, ...(pot ? { pot } : {}),
    orders: orders.map((order, i) => ({ order, value: orderValues[i]!, pool: pools.get(legs[i]!.pool)!.pool, poolValue: pools.get(legs[i]!.pool)!.utxo.assets })),
  });
  if (problems.length && !req.skipPreflight) throw new LimitError("APP", problems.join("; "));

  const orderAddress = found.network.orderAddress;
  const intent = makeIntent(req, "agent_trade", orderValues.map((assets) => ({ to: orderAddress, assets })));
  intent.trade = {
    app: "sundae",
    pool: legs.map((l) => l.pool).join(","),
    amount_in: legs.map((l) => l.amountIn.toString()).join(","),
    minimum_receive: orders.map((o) => o.minReceived.amount.toString()).join(","),
  };
  const built = await buildTradeTx(req, {
    adapter, redeemer: PLACE, intent, v, refs: [config.utxo, ...[...pools.values()].map((p) => p.utxo)],
    orders: orders.map((o, i) => ({ address: orderAddress, datum: orderDatumToData(o), value: orderValues[i]! })),
  });
  return {
    tx: built.tx, fee: built.fee, next: built.next, intent, validity: { lower: v.lower, upper: v.upper }, held: [],
    order: { minimumReceive: orders[0]!.minReceived.amount, expiry: orders[0]!.deadline },
    orders, orderValues, orderValue: add(...orderValues), fair: fairs[0]!,
  };
}
