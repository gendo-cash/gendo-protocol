// Where an app's name turns into its code. Other layers ask the registry and never name a specific app.
import type { Assets, LucidEvolution, Network, Script, UTxO } from "@lucid-evolution/lucid";
import type { BuiltSpend, SpendRequest } from "../agent.js";
import { appFor, type AppDeployment, type AppName, type CatalogueNetwork } from "./catalogue.js";
import { findAdapterRef, minswapAdapter } from "./minswap/adapter.js";
import { orderDatumFromData, settingsFromData } from "./minswap/data.js";
import { resolvePool } from "./minswap/pools.js";
import { tradeProblems } from "./minswap/rules.js";
import { orderStatus, type Get, type OrderStatus } from "./minswap/status.js";
import { buildAgentTrade, findPool, type TradeRequest } from "./minswap/trade.js";
import { findAdapterRef as findSundaeAdapterRef, sundaeAdapter, sundaeNetwork } from "./sundae/adapter.js";
import { orderDatumFromData as sundaeOrderFromData, settingsFromData as sundaeSettingsFromData } from "./sundae/data.js";
import { resolvePool as resolveSundaePool } from "./sundae/pools.js";
import { placeProblems } from "./sundae/rules.js";
import { buildAgentTrade as buildSundaeTrade, findPool as findSundaePool, type SundaeTradeRequest } from "./sundae/trade.js";
import { poolReserves as sundaeReserves } from "./sundae/quote.js";

export type { AppName };
/** One swap through an app: sell `amountIn` of the pool's asset A (`aToB`) or B. `pool` is the app's pool id. */
export type AppTradeRequest = Omit<SpendRequest, "payments"> & { app: AppName; pool: string; amountIn: bigint; aToB: boolean; adapterRef?: UTxO };
/** What every app's trade builder returns: the tx, and the first order's terms. */
export type AppBuiltTrade = BuiltSpend & { order: { minimumReceive: bigint; expiry: bigint }; orderValue: Assets; fair: bigint };
export type OrderStatusQuery = Parameters<typeof orderStatus>[1] & { app: AppName };
export type ResolvedPool = { lpName: string; label: string; assetA: string; assetB: string };

export interface AppModule {
  name: AppName;
  adapter(network: Network): { script: Script; hash: string; rewardAddress: string };
  orderAddress(network: Network): string;
  settingsFromData(cbor: string): unknown;
  /** The adapter's published reference script, if one can be found. */
  findAdapterRef(lucid: LucidEvolution, network: Network): Promise<UTxO | undefined>;
  buildTrade(req: AppTradeRequest): Promise<AppBuiltTrade>;
  orderStatus(get: Get, q: OrderStatusQuery): Promise<OrderStatus>;
  tradeProblems(q: unknown): string[];
  /** A pool named by label, LP asset name or "<unit>/<unit>", with its live assets. */
  resolvePool(lucid: LucidEvolution, network: CatalogueNetwork<AppDeployment>, name: string): Promise<ResolvedPool>;
  reserves(lucid: LucidEvolution, lpName: string): Promise<{ a: bigint; b: bigint }>;
  /**
   * What an order output's inline datum says, or null if it isn't one of this app's orders.
   * `sells`/`buys` (units) when the datum names them; otherwise they follow from the pool and `aToB`.
   */
  orderFromData(cbor: string): { poolId: string; aToB: boolean; minimumReceive: bigint; sells?: string; buys?: string } | null;
  /** The vault's rules for this app, as the agent reads them (get_budget); undefined if unreadable. */
  agentView(network: CatalogueNetwork<AppDeployment>, settingsCbor: string): Record<string, unknown> | undefined;
  /** What fills this app's orders, for the agent ("Minswap's batchers"). */
  filledBy: string;
}

const adaOf = (l: bigint) => Number(l) / 1e6;
/** Pools as labels where the catalogue knows them; "any" lists the known ones alongside. */
const poolsView = (network: CatalogueNetwork<AppDeployment>, pools: "any" | string[]) => ({
  pools: pools === "any" ? ("any" as const) : pools.map((id) => network.pools.find((p) => p.lpName === id)?.label ?? id),
  ...(pools === "any" ? { known_pools: network.pools.map((p) => p.label) } : {}),
});
const readable = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

const minswapModule: AppModule = {
  name: "minswap",
  adapter: minswapAdapter,
  orderAddress(network) {
    const found = appFor("minswap", network);
    if (!found) throw new Error(`Minswap isn't deployed on ${network}`);
    return found.network.orderAddress;
  },
  settingsFromData,
  findAdapterRef,
  buildTrade: (req) => buildAgentTrade(req as TradeRequest),
  orderStatus: (get, q) => orderStatus(get, q),
  tradeProblems: (q) => tradeProblems(q as Parameters<typeof tradeProblems>[0]),
  resolvePool: (lucid, network, name) => resolvePool(lucid, network as CatalogueNetwork, name),
  async reserves(lucid, lpName) {
    const { pool } = await findPool({ lucid }, lpName);
    return { a: pool.reserveA, b: pool.reserveB };
  },
  orderFromData(cbor) {
    const o = orderDatumFromData(cbor);
    return o ? { poolId: o.lp.name, aToB: o.aToB, minimumReceive: o.minimumReceive } : null;
  },
  agentView(network, cbor) {
    const s = readable(() => settingsFromData(cbor));
    // "any": any genuine Minswap pool, named by label, LP asset name or "<unit>/<unit>".
    return s && {
      ...poolsView(network, s.pools),
      max_slippage_pct: Number(s.maxSlippageBps) / 100,
      max_batcher_fee_ada: adaOf(s.maxBatcherFee),
      max_order_lifetime_minutes: Number(s.maxOrderTtlMs) / 60_000,
      cancel_tip_ada: adaOf(s.maxCancelTip),
    };
  },
  filledBy: "Minswap's batchers",
};

const unitOf = (a: { policy: string; name: string }) => (a.policy === "" ? "lovelace" : a.policy + a.name);

const sundaeModule: AppModule = {
  name: "sundae",
  adapter: sundaeAdapter,
  orderAddress: (network) => sundaeNetwork(network).orderAddress,
  settingsFromData: sundaeSettingsFromData,
  findAdapterRef: findSundaeAdapterRef,
  buildTrade: (req) => buildSundaeTrade(req as SundaeTradeRequest),
  orderStatus: (get, q) => orderStatus(get, q),
  tradeProblems: (q) => placeProblems(q as Parameters<typeof placeProblems>[0]),
  resolvePool: resolveSundaePool,
  async reserves(lucid, lpName) {
    const { utxo, pool } = await findSundaePool(lucid, lpName);
    return sundaeReserves(pool, utxo.assets);
  },
  orderFromData(cbor) {
    const o = sundaeOrderFromData(cbor);
    // Sundae pools order their assets (ADA first), so selling ADA is selling asset A.
    return o ? { poolId: o.poolIdent, aToB: o.offer.policy === "", minimumReceive: o.minReceived.amount, sells: unitOf(o.offer), buys: unitOf(o.minReceived) } : null;
  },
  agentView(network, cbor) {
    const s = readable(() => sundaeSettingsFromData(cbor));
    // "any": any genuine SundaeSwap pool, named by label or pool ident.
    return s && {
      ...poolsView(network, s.pools),
      max_slippage_pct: Number(s.maxSlippageBps) / 100,
      max_protocol_fee_ada: adaOf(s.maxProtocolFee),
      max_order_lifetime_minutes: Number(s.maxOrderTtlMs) / 60_000,
    };
  },
  filledBy: "SundaeSwap's scoopers",
};

const MODULES: AppModule[] = [minswapModule, sundaeModule];

export const registeredApps = (): AppModule[] => [...MODULES];

export const appModule = (name: string): AppModule | undefined => MODULES.find((m) => m.name === name);

/** The app whose adapter on `network` has this script hash. */
export function appByAdapter(network: Network, adapterHash: string): AppModule | undefined {
  return MODULES.find((m) => {
    try {
      return m.adapter(network).hash === adapterHash;
    } catch {
      return false; // not deployed on this network
    }
  });
}

/** Every registered app's scripts as the catalogue lists them on `network`: what a co-signer checks a config against. */
export function catalogueAppScripts(network: Network): Record<string, { adapter: string; orderScript: string }> {
  return Object.fromEntries(
    MODULES.flatMap((m) => {
      const found = appFor<AppDeployment>(m.name, network);
      return found ? [[m.name, { adapter: m.adapter(network).hash, orderScript: found.network.deployment.orderScript }] as const] : [];
    }),
  );
}
