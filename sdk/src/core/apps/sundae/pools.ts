import { isPoolNamed } from "../catalogue.js";
// Naming a SundaeSwap pool: by catalogue label, pool ident, or its two assets (catalogue pools only:
// an ident can't be derived from the assets).
import type { LucidEvolution } from "@lucid-evolution/lucid";
import type { CatalogueNetwork, AppDeployment } from "../catalogue.js";
import { findPool } from "./trade.js";

const unitOfAsset = (a: { policy: string; name: string }) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/** A pool by catalogue label, ident (56 hex), or "lovelace/<unit>" (either order) of a catalogue pool, with its live assets. */
export async function resolvePool(lucid: LucidEvolution, network: CatalogueNetwork<AppDeployment>, name: string) {
  const units = name.split("/").map((u) => u.trim()).map((u) => (u === "ADA" ? "lovelace" : u));
  const known =
    network.pools.find((x) => isPoolNamed(x, name)) ??
    (units.length === 2 ? network.pools.find((x) => (x.assetA === units[0] && x.assetB === units[1]) || (x.assetA === units[1] && x.assetB === units[0])) : undefined);
  const ident = known?.lpName ?? (/^[0-9a-f]{56}$/.test(name) ? name : undefined);
  if (!ident) throw Object.assign(new Error(`unknown pool ${name}; name it by label, pool ident, or the two assets of a listed pool`), { code: "APP" });
  const { pool } = await findPool(lucid, ident).catch(() => {
    throw Object.assign(new Error(`no SundaeSwap pool ${name}`), { code: "APP" });
  });
  return { lpName: ident, label: known?.label ?? name, assetA: unitOfAsset(pool.assetA), assetB: unitOfAsset(pool.assetB) };
}
