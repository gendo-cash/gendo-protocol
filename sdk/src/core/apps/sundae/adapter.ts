// The SundaeSwap adapter's script for a network: the compiled validator with that
// network's SundaeSwap deployment applied (onchain/validators/apps/sundae.ak).
import { applyDoubleCborEncoding, applyParamsToScript, validatorToRewardAddress, validatorToScriptHash, type LucidEvolution, type Network, type Script, type UTxO } from "@lucid-evolution/lucid";
import blueprint from "../../../../../onchain/plutus.json" with { type: "json" };
import type { AppConfig } from "../../data.js";
import { refHolderAddress } from "../../vault.js";
import { appFor, type CatalogueNetwork, type SundaeDeployment } from "../catalogue.js";
import { settingsToData, type SundaeSettings } from "./data.js";

export type { SundaeDeployment };

/** SundaeSwap's catalogue entry on `network`, or undefined where it isn't deployed. */
export const sundaeFor = (network: Network) => appFor<SundaeDeployment>("sundae", network);

export function sundaeNetwork(network: Network): CatalogueNetwork<SundaeDeployment> {
  const found = sundaeFor(network);
  if (!found) throw new Error(`SundaeSwap isn't deployed on ${network}`);
  return found.network;
}

export function sundaeAdapter(network: Network): { script: Script; hash: string; rewardAddress: string } {
  const d = sundaeNetwork(network).deployment;
  const v = blueprint.validators.find((x: { title: string }) => x.title === "apps/sundae.sundae.withdraw");
  if (!v) throw new Error("SundaeSwap adapter not found in the blueprint");
  const script: Script = { type: "PlutusV3", script: applyDoubleCborEncoding(applyParamsToScript(v.compiledCode, [d.poolScript, d.poolPolicy, d.orderScript])) };
  return { script, hash: validatorToScriptHash(script), rewardAddress: validatorToRewardAddress(network, script) };
}

/**
 * The adapter's published reference script: the catalogue's pinned one when it lists it,
 * otherwise any copy parked at the always-fail holder. A stale copy (an older adapter) is ignored.
 */
export async function findAdapterRef(lucid: LucidEvolution, network: Network): Promise<UTxO | undefined> {
  const found = sundaeFor(network);
  if (!found) return undefined;
  const want = sundaeAdapter(network).script.script;
  const candidates = found.network.adapterRef ? await lucid.utxosByOutRef([found.network.adapterRef]) : await lucid.utxosAt(refHolderAddress(network));
  return candidates.find((u) => u.scriptRef?.script === want);
}

/** The vault config entry that enables SundaeSwap on `network` with the owners' settings. */
export function sundaeAppConfig(network: Network, settings: SundaeSettings): AppConfig {
  return { name: "sundae", adapter: sundaeAdapter(network).hash, orderScript: sundaeNetwork(network).deployment.orderScript, settings: settingsToData(settings) };
}
