// tradeOnce: the idempotent agent trade, the twin of payOnce (same journal and chain checks:
// one order per intent id, never two).
import { appModule, type AppBuiltTrade, type AppName, type AppTradeRequest } from "./apps/registry.js";
import { spendOnce, type OnceDeps } from "./pay.js";

export type TradeResult = { status: "traded"; txHash: string; built: AppBuiltTrade } | { status: "already-traded"; txHash: string; source: "journal" | "chain" };

/** `app` names the app the order goes to (minswap when left out). */
export async function tradeOnce(req: Omit<AppTradeRequest, "allowance" | "config" | "app"> & { allowanceUnit: string; app?: AppName }, deps: OnceDeps): Promise<TradeResult> {
  const { app = "minswap", ...rest } = req;
  const mod = appModule(app) ?? (() => { throw Object.assign(new Error(`unknown app ${app}`), { code: "APP" }); })();
  const r = await spendOnce(rest, deps, (b) => mod.buildTrade({ ...(b as Omit<AppTradeRequest, "app">), app }));
  return r.status === "paid" ? { status: "traded", txHash: r.txHash, built: r.built } : { status: "already-traded", txHash: r.txHash, source: r.source };
}
