// The Minswap adapter's script for a network: the compiled validator with that
// network's Minswap deployment applied (onchain/validators/apps/minswap.ak).
import { applyDoubleCborEncoding, applyParamsToScript, validatorToRewardAddress, validatorToScriptHash, type LucidEvolution, type Network, type Script, type UTxO } from "@lucid-evolution/lucid";
import blueprint from "../../../../../onchain/plutus.json" with { type: "json" };
import type { AppConfig } from "../../data.js";
import { refHolderAddress } from "../../vault.js";
import { appFor } from "../catalogue.js";
import { settingsToData, type MinswapSettings } from "./data.js";

export function minswapAdapter(network: Network): { script: Script; hash: string; rewardAddress: string } {
  const found = appFor("minswap", network);
  if (!found) throw new Error(`Minswap isn't deployed on ${network}`);
  const v = blueprint.validators.find((x: { title: string }) => x.title === "apps/minswap.minswap.withdraw");
  if (!v) throw new Error("Minswap adapter not found in the blueprint");
  const d = found.network.deployment;
  const script: Script = { type: "PlutusV3", script: applyDoubleCborEncoding(applyParamsToScript(v.compiledCode, [d.lpPolicy, d.poolScript, d.orderScript])) };
  return { script, hash: validatorToScriptHash(script), rewardAddress: validatorToRewardAddress(network, script) };
}

/**
 * The adapter's published reference script: the catalogue's pinned one when it lists it (preprod),
 * otherwise any copy parked at the always-fail holder (a devnet publishes it there). A stale copy
 * (an older adapter) is ignored. A trade that carries the adapter inline on top of the vault's
 * script doesn't fit a transaction.
 */
export async function findAdapterRef(lucid: LucidEvolution, network: Network): Promise<UTxO | undefined> {
  const found = appFor("minswap", network);
  if (!found) return undefined;
  const want = minswapAdapter(network).script.script;
  const candidates = found.network.adapterRef
    ? await lucid.utxosByOutRef([found.network.adapterRef])
    : await lucid.utxosAt(refHolderAddress(network));
  return candidates.find((u) => u.scriptRef?.script === want);
}

/** The vault config entry that enables Minswap on `network` with the owners' settings. */
export function minswapAppConfig(network: Network, settings: MinswapSettings): AppConfig {
  const found = appFor("minswap", network)!;
  return { name: "minswap", adapter: minswapAdapter(network).hash, orderScript: found.network.deployment.orderScript, settings: settingsToData(settings) };
}
