// Mission pots: what an allowance's orders earn, waiting at the vault to return to it. An order's receiver writes a
// pot (an inline PotDatum, or its hash on Minswap, whose orders hold only a hash); `Absorb` merges pots into their
// allowance. Anyone can forge a pot, so the agent only absorbs pots its own orders created (session.absorbOwn).
import type { Assets, LucidEvolution, TxSignBuilder, UTxO } from "@lucid-evolution/lucid";
import { datumHashEvaluator } from "./evaluator.js";
import { add } from "./assets.js";
import type { AllowanceUtxo, ConfigUtxo } from "./chain.js";
import { potDatumHash, potFromData, potToData, spendRedeemer, type AssetCap, type Hex } from "./data.js";
import { unitOf } from "./limits.js";
import { resolveLogicRef, withLogic } from "./logic.js";
import type { Vault } from "./vault.js";

/** The most pots one Absorb carries: `validators/logic.ak` benches this size at under 50% of the per-tx limit. */
export const MAX_POTS_PER_ABSORB = 5;

export class PotError extends Error {
  constructor(public readonly code: "PAUSED" | "NOT_REINVEST" | "NO_POTS" | "TOKEN", message: string) {
    super(`${code}: ${message}`);
  }
}

/** A pot's value as the allowance's caps see it: every token (not ADA) must be one it has a cap for. */
export function potFitsCaps(assets: Assets, caps: AssetCap[]): boolean {
  const capped = new Set(caps.map((c) => unitOf(c.policy, c.name)));
  return Object.keys(assets).every((u) => u === "lovelace" || capped.has(u));
}

/**
 * The vault's UTxOs shaped like pots of this allowance: no vault token, at the canonical address, and an
 * inline `PotDatum` naming it or the hash of one (a Minswap receiver). Shape only: anyone can forge one.
 */
export function potsOf(utxos: UTxO[], vault: Vault, allowance: Hex): UTxO[] {
  const hash = potDatumHash(allowance);
  return utxos.filter((u) => {
    if (u.address !== vault.address || Object.keys(u.assets).some((k) => k.startsWith(vault.hash))) return false;
    if (u.datumHash === hash) return true;
    if (!u.datum) return false;
    try {
      return potFromData(u.datum).allowance === allowance;
    } catch {
      return false;
    }
  });
}

/**
 * Every pot at the vault the owners could take back: inline ones name their budget; a datum-hash pot is only
 * known by hashing `names` (the budgets alive, or the one the owners name).
 */
export function potsAt(utxos: UTxO[], vault: Vault, names: Hex[]): { utxo: UTxO; allowance: Hex }[] {
  const hashes = new Map(names.map((n) => [potDatumHash(n), n]));
  return utxos.flatMap((utxo) => {
    if (utxo.address !== vault.address || Object.keys(utxo.assets).some((k) => k.startsWith(vault.hash))) return [];
    if (utxo.datumHash && !utxo.datum) {
      const name = hashes.get(utxo.datumHash);
      return name ? [{ utxo, allowance: name }] : [];
    }
    if (!utxo.datum) return [];
    try {
      return [{ utxo, allowance: potFromData(utxo.datum).allowance }];
    } catch {
      return [];
    }
  });
}

/** A UTxO at the vault that isn't treasury: a pot naming any allowance, inline, or a datum-hash output (a pot this vault can't name without its allowance). */
export function looksLikePot(u: UTxO): boolean {
  if (u.datumHash && !u.datum) return true;
  if (!u.datum) return false;
  try {
    potFromData(u.datum);
    return true;
  } catch {
    return false;
  }
}

const ttlOf = (config: ConfigUtxo, validityMs = 10 * 60_000) => Math.min(validityMs, Number(config.config.maxTxValidityMs));

/**
 * Move pots into their allowance, value exact, datum unchanged: the fee comes from the selected wallet's own
 * ADA (its collateral too), never the pots. The chain re-checks everything; `pots` must be this allowance's.
 */
export async function buildAbsorb(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  allowance: AllowanceUtxo,
  pots: UTxO[],
  opts: { refScript?: UTxO; logicRef?: UTxO | null; now?: number; validityMs?: number } = {},
): Promise<TxSignBuilder> {
  if (config.config.paused) throw new PotError("PAUSED", "the vault is paused; what its orders earned waits until the owners resume it");
  if (!allowance.datum.reinvest) throw new PotError("NOT_REINVEST", "this budget doesn't reinvest: what its orders earned goes to the owners");
  if (pots.length < 1 || pots.length > MAX_POTS_PER_ABSORB) throw new PotError("NO_POTS", `an absorb carries 1 to ${MAX_POTS_PER_ABSORB} pots`);
  if (pots.some((p) => !potFitsCaps(p.assets, allowance.datum.caps))) throw new PotError("TOKEN", "a pot holds a token this budget has no limit for; the owners can take it back");
  const name = allowance.unit.slice(56);
  // A datum-hash pot (Minswap) is spent with its preimage, which we know: the chain never saw it.
  const inputs = pots.map((p) => (p.datumHash && !p.datum ? { ...p, datum: potToData(name) } : p));
  const total = add(allowance.utxo.assets, ...pots.map((p) => p.assets));
  let b = lucid
    .newTx()
    .collectFrom([allowance.utxo, ...inputs], spendRedeemer({ kind: "Absorb" }))
    .readFrom(opts.refScript ? [config.utxo, opts.refScript] : [config.utxo])
    .pay.ToContract(vault.address, { kind: "inline", value: allowance.utxo.datum! }, total)
    .validTo((opts.now ?? Date.now()) + ttlOf(config, opts.validityMs));
  if (!opts.refScript) b = b.attach.SpendingValidator(vault.script);
  return withLogic(b, vault, "trade", await resolveLogicRef(lucid, "trade", opts.logicRef)).complete({ setCollateral: 1_500_000n, evaluator: datumHashEvaluator });
}
