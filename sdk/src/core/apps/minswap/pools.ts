import { isPoolNamed } from "../catalogue.js";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import type { CatalogueNetwork } from "../catalogue.js";
import type { MinswapPool } from "./data.js";
import { lpNameOf } from "./quote.js";
import { findPool } from "./trade.js";

const unitOfAsset = (a: MinswapPool["assetA"]) => (a.policy === "" ? "lovelace" : a.policy + a.name);

/**
 * A pool by catalogue label, LP asset name, or its two assets ("lovelace/<unit>", either order).
 * Its assets come from the live pool on chain, so pools outside the catalogue work too.
 */
export async function resolvePool(lucid: LucidEvolution, network: CatalogueNetwork, name: string) {
  const known = network.pools.find((x) => isPoolNamed(x, name));
  const units = name.split("/").map((u) => u.trim()).map((u) => (u === "ADA" ? "lovelace" : u));
  const asAsset = (u: string) => (u === "lovelace" ? { policy: "", name: "" } : { policy: u.slice(0, 56), name: u.slice(56) });
  const candidates = known
    ? [known.lpName]
    : /^[0-9a-f]{64}$/.test(name)
      ? [name]
      : units.length === 2 && units.every((u) => u === "lovelace" || /^[0-9a-f]{56,120}$/.test(u))
        ? [0, 1].map((i) => lpNameOf({ assetA: asAsset(units[i]!), assetB: asAsset(units[1 - i]!) }))
        : [];
  if (!candidates.length) throw Object.assign(new Error(`unknown pool ${name}; name it by label, LP asset name or "lovelace/<unit>"`), { code: "APP" });
  for (const lpName of candidates) {
    try {
      const { pool } = await findPool({ lucid }, lpName);
      return { lpName, label: known?.label ?? name, assetA: unitOfAsset(pool.assetA), assetB: unitOfAsset(pool.assetB) };
    } catch {
      // not this one (or the other asset order)
    }
  }
  throw Object.assign(new Error(`no Minswap pool ${name}`), { code: "APP" });
}
