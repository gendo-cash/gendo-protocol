// Vault identity: the compiled script with its seed parameter applied, plus
// the derived address, policy and token names. Everything here is a pure
// function of (blueprint, seed), so rotating owners can never change it.
import { blake2b } from "@noble/hashes/blake2b";
import {
  Data,
  applyDoubleCborEncoding,
  applyParamsToScript,
  getAddressDetails,
  validatorToAddress,
  validatorToScriptHash,
  type Network,
  type Script,
} from "@lucid-evolution/lucid";
import blueprint from "../../../onchain/plutus.json" with { type: "json" };
import { fromHex, toHex, utf8ToHex } from "./bytes.js";
import { outRefToData, type Hex } from "./data.js";

export const CONFIG_TOKEN_NAME = utf8ToHex("config");

export type OutRef = { txHash: Hex; outputIndex: number };

export type Vault = {
  network: Network;
  seed: OutRef;
  script: Script;
  hash: Hex; // = spend payment credential = mint policy id
  address: string; // canonical: no stake credential
  configUnit: string;
};

// The compiled validators, bundled with the code (onchain/plutus.json), so the
// same vault identity is derived in Node and in the browser.
function compiled(title: string): string {
  const v = blueprint.validators.find((x: { title: string }) => x.title === title);
  if (!v) throw new Error(`${title} not found in blueprint`);
  return v.compiledCode;
}

export function loadCompiledCode(): string {
  return compiled("vault.vault.spend");
}

/** The shared logic, split by path (onchain/validators/logic.ak): one of each per network, unparameterised. */
export type LogicGroup = "pay" | "trade" | "owner";
const shared = new Map<string, { script: Script; hash: Hex }>();
const load = (key: string, code: () => string) => {
  let s = shared.get(key);
  if (!s) {
    const script: Script = { type: "PlutusV3", script: applyDoubleCborEncoding(code()) };
    s = { script, hash: validatorToScriptHash(script) };
    shared.set(key, s);
  }
  return s;
};
export const logicScript = (group: LogicGroup): Script => load(group, () => compiled(`logic.${group}.withdraw`)).script;
export const logicHashOf = (group: LogicGroup): Hex => load(group, () => compiled(`logic.${group}.withdraw`)).hash;

/** How long a switch of logics waits before anyone may activate it: 48 h; 2 min on local networks (devnet, emulator). */
export const upgradeDelayMs = (network: Network): bigint => (network === "Custom" ? 120_000n : 172_800_000n);

/** The guard (onchain/validators/guard.ak): frozen, one per network, for the owners' override and switching logics. */
const loadGuard = (network: Network) =>
  load(`guard:${network}`, () => applyParamsToScript(compiled("guard.guard.withdraw"), [upgradeDelayMs(network)]));
export const guardScript = (network: Network): Script => loadGuard(network).script;
export const guardHash = (network: Network): Hex => loadGuard(network).hash;

/** Refuse mainnet. This MVP is preprod-only. */
export function assertTestNetwork(network: Network) {
  if (network === "Mainnet") throw new Error("refusing to operate on Mainnet (preprod MVP)");
}

/** A current vault: the forwarder with its seed and the network's guard applied. */
export function makeVault(network: Network, seed: OutRef): Vault {
  return vaultOf(network, seed, applyParamsToScript(loadCompiledCode(), [outRefToData(seed.txHash, seed.outputIndex), guardHash(network)]));
}

/** A vault of older code, parameterised by its seed alone (legacy.ts). */
export function vaultFromCode(network: Network, seed: OutRef, compiledCode: string): Vault {
  return vaultOf(network, seed, applyParamsToScript(compiledCode, [outRefToData(seed.txHash, seed.outputIndex)]));
}

function vaultOf(network: Network, seed: OutRef, applied: string): Vault {
  assertTestNetwork(network);
  const script: Script = { type: "PlutusV3", script: applyDoubleCborEncoding(applied) };
  const hash = validatorToScriptHash(script);
  const address = validatorToAddress(network, script); // no stake credential
  const details = getAddressDetails(address);
  if (details.networkId !== 0) throw new Error("vault address is not a testnet address");
  if (details.stakeCredential) throw new Error("vault address must not carry a stake credential");
  return { network, seed, script, hash, address, configUnit: hash + CONFIG_TOKEN_NAME };
}

/** Always-fail address where the vault's reference script is parked. */
export function refHolderAddress(network: Network): string {
  return validatorToAddress(network, { type: "PlutusV3", script: applyDoubleCborEncoding(compiled("ref_holder.ref_holder.else")) });
}

/** blake2b_224(cbor(OutputReference)), as `allowance.allowance_name`. */
export function allowanceName(ref: OutRef): Hex {
  const cbor = Data.to(outRefToData(ref.txHash, ref.outputIndex));
  return toHex(blake2b(fromHex(cbor), { dkLen: 28 }));
}

export const blake2b256 = (bytes: Uint8Array): Hex => toHex(blake2b(bytes, { dkLen: 32 }));

/** A vault's one-line id, shared by owners and operators: gendo:<network>:<seed tx>#<i>[:<ref-script tx>#<i>]. */
export type VaultId = { network: Network; seed: OutRef; refScript?: OutRef };

export const formatVaultId = (v: VaultId) =>
  ["gendo", v.network.toLowerCase(), `${v.seed.txHash}#${v.seed.outputIndex}`, ...(v.refScript ? [`${v.refScript.txHash}#${v.refScript.outputIndex}`] : [])].join(":");

export function parseVaultId(id: string): VaultId {
  const ref = (x: string): OutRef => {
    const m = /^([0-9a-f]{64})#(\d{1,5})$/.exec(x);
    if (!m) throw new Error(`bad vault id part ${x}`);
    return { txHash: m[1]!, outputIndex: Number(m[2]) };
  };
  const [tag, net, seed, refScript, ...extra] = id.trim().split(":");
  if (tag !== "gendo" || !net || !seed || extra.length) throw new Error("a vault id looks like gendo:preprod:<tx>#<i>[:<tx>#<i>]");
  const network = ({ preprod: "Preprod", custom: "Custom" } as Record<string, Network>)[net];
  if (!network) throw new Error(`unknown network ${net}`);
  return { network, seed: ref(seed), ...(refScript ? { refScript: ref(refScript) } : {}) };
}
