// The vault's datums and addresses for the light read path (no Lucid). Mirrors
// sdk/src/core/data.ts constructor by constructor; tests check the two agree.
import { blake2b } from "@noble/hashes/blake2b";
import { bech32 } from "@scure/base";
import type { AllowanceDatum, ConfigDatum, Credential, HeldDatum, PlutusAddress } from "../core/data.js";
import { fromHex, toHex } from "../core/bytes.js";
import { asBytes, asConstr, asInt, asList, decodePlutusData, encodePlutusData, type PData } from "./plutus-cbor.js";
import { hexToUtf8 } from "../core/bytes.js";

export type ReadNetwork = "Preprod" | "Preview" | "Custom";

export type VaultVersion = 1 | 2 | 3 | 4;

export function configFromCbor(hex: string): ConfigDatum {
  return versionedConfigFromCbor(hex, 4).config;
}

/**
 * A config of any shape: 3 (with a hold, six fields; current vaults and the single-script ones), 2 (apps, no hold:
 * five) or 1 (before apps: four). The chain validates every config it accepts, so the shape tells the version. `only`
 * refuses the others. Older versions read with no apps and no hold.
 */
export function versionedConfigFromCbor(hex: string, only?: VaultVersion): { config: ConfigDatum; version: VaultVersion } {
  const d = decodePlutusData(hex);
  const n = d.k === "constr" ? d.fields.length : 0;
  const version: VaultVersion = n === 4 ? 1 : n === 5 ? 2 : n === 6 ? 3 : 4;
  if (only && version !== only) throw new Error(`expected a version ${only} config`);
  // Version 4 leads with the logics it names and any switch waiting; the rest is shared.
  const all = asConstr(d, 0, version === 4 ? 8 : version + 3);
  const [logicsD, pendingD] = version === 4 ? all : [];
  const [owners, threshold, paused, maxTx, apps, holdMs] = version === 4 ? all.slice(2) : all;
  let pending: { logics: string[]; after: bigint } | undefined;
  if (pendingD) {
    const o = pendingD as { k: string; index: number };
    if (o.k !== "constr" || o.index > 1) throw new Error("bad Option");
    if (o.index === 0) {
      const [p] = asConstr(pendingD, 0, 1);
      const [l, after] = asConstr(p!, 0, 2);
      pending = { logics: asList(l!).map(asBytes), after: asInt(after!) };
    }
  }
  const p = paused!;
  if (p.k !== "constr" || p.fields.length !== 0 || p.index > 1) throw new Error("bad Bool");
  const config = {
    logics: logicsD ? asList(logicsD).map(asBytes) : [],
    ...(pending ? { pending } : {}),
    owners: asList(owners!).map(asBytes),
    threshold: asInt(threshold!),
    paused: p.index === 1,
    maxTxValidityMs: asInt(maxTx!),
    apps: apps === undefined ? [] : asList(apps).map((a) => {
      const [name, adapter, orderScript, settings] = asConstr(a, 0, 4);
      return { name: hexToUtf8(asBytes(name!)), adapter: asBytes(adapter!), orderScript: asBytes(orderScript!), settings: encodePlutusData(settings!) };
    }),
    holdMs: holdMs === undefined ? 0n : asInt(holdMs),
  };
  return { config, version };
}

const credential = (d: PData): Credential => {
  const c = d as { k: "constr"; index: number };
  const [hash] = asConstr(d, undefined, 1);
  if (c.index > 1) throw new Error("bad credential");
  return { type: c.index === 0 ? "Key" : "Script", hash: asBytes(hash!) };
};

function address(d: PData): PlutusAddress {
  const [pay, stakeOpt] = asConstr(d, 0, 2);
  const opt = stakeOpt as { k: string; index: number };
  if (opt.k !== "constr") throw new Error("bad stake option");
  if (opt.index === 1) return { payment: credential(pay!), stake: null };
  const [ref] = asConstr(stakeOpt!, 0, 1);
  const r = ref as { k: string; index: number };
  if (r.k === "constr" && r.index === 0) return { payment: credential(pay!), stake: credential(asConstr(ref!, 0, 1)[0]!) };
  const [a, b, c] = asConstr(ref!, 1, 3);
  return { payment: credential(pay!), stake: { pointer: [asInt(a!), asInt(b!), asInt(c!)] } };
}

/** An allowance of a vault of `version` (1: before apps, eight fields; 2: nine; 3: before reinvest, nine, and after it, ten). */
export function allowanceFromCbor(hex: string, version: VaultVersion = 3): AllowanceDatum {
  const d = decodePlutusData(hex);
  const [agent, dests, caps, spent, ws, period, exp, maxFee, apps, reinvest] = asConstr(d, 0, version === 1 ? 8 : version === 2 || fieldCount(d) === 9 ? 9 : 10);
  return {
    agent: asBytes(agent!),
    destinations: asList(dests!).map(address),
    caps: asList(caps!).map((c) => {
      const [policy, name, windowCap, txCap] = asConstr(c, 0, 4);
      return { policy: asBytes(policy!), name: asBytes(name!), windowCap: asInt(windowCap!), txCap: asInt(txCap!) };
    }),
    spent: asList(spent!).map(asInt),
    windowStart: asInt(ws!),
    periodMs: asInt(period!),
    expiresAt: asInt(exp!),
    maxFee: asInt(maxFee!),
    apps: apps === undefined ? [] : asList(apps).map((n) => hexToUtf8(asBytes(n))),
    reinvest: reinvest !== undefined && boolOf(reinvest),
  };
}

/** A pot's datum (`PotDatum { allowance }`): the allowance's token name, or undefined for any other shape. */
export function potFromCbor(hex: string): string | undefined {
  try {
    const [name] = asConstr(decodePlutusData(hex), 0, 1);
    const n = asBytes(name!);
    return n.length === 56 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** What a datum-hash pot carries: blake2b-256 of the pot datum's bytes. */
export const potHashHex = (name: string): string => toHex(blake2b(fromHex(`d8799f581c${name}ff`), { dkLen: 32 }));

const fieldCount = (d: PData) => (d.k === "constr" ? d.fields.length : -1);
const boolOf = (d: PData) => asConstr(d).length === 0 && (d as { index: number }).index === 1;

/** A held payment's datum (v3); throws on any other shape. */
export function heldFromCbor(hex: string): HeldDatum {
  const [payee, releaseAfter, agent, allowance, intentHash, releaseFee] = asConstr(decodePlutusData(hex), 0, 6);
  return {
    payee: address(payee!), releaseAfter: asInt(releaseAfter!), agent: asBytes(agent!), allowance: asBytes(allowance!), intentHash: asBytes(intentHash!),
    releaseFee: asInt(releaseFee!),
  };
}

/** Variable-length natural number (CIP-19 pointer addresses). */
function varUint(n: bigint): number[] {
  const out = [Number(n & 0x7fn)];
  for (n >>= 7n; n > 0n; n >>= 7n) out.unshift(Number(n & 0x7fn) | 0x80);
  return out;
}

/** CIP-19 address bytes, then bech32. Testnet networks only. */
export function addressToBech32(a: PlutusAddress, network: ReadNetwork): string {
  void network; // every ReadNetwork is a testnet: network id 0, prefix addr_test
  const payScript = a.payment.type === "Script";
  let type: number;
  let tail: number[] = [];
  if (a.stake === null) type = payScript ? 7 : 6;
  else if ("pointer" in a.stake) {
    type = payScript ? 5 : 4;
    tail = a.stake.pointer.flatMap(varUint);
  } else {
    type = (payScript ? 1 : 0) | (a.stake.type === "Script" ? 2 : 0);
    tail = [...fromHex(a.stake.hash)];
  }
  const bytes = new Uint8Array([(type << 4) | 0, ...fromHex(a.payment.hash), ...tail]);
  return bech32.encode("addr_test", bech32.toWords(bytes), 1000);
}

/** The vault's canonical address: its policy id is the script hash; no stake part. */
export const scriptAddress = (policy: string, network: ReadNetwork) =>
  addressToBech32({ payment: { type: "Script", hash: policy }, stake: null }, network);

/** A Minswap order of ours (see core/apps/minswap/data.ts), without Lucid; null for any other shape. */
export function orderFromCbor(hex: string): { adapter: string; lpPolicy: string; lpName: string; aToB: boolean; amount: bigint; minimumReceive: bigint; maxBatcherFee: bigint; expiry: bigint; tip: bigint } | null {
  try {
    const [canceller, , , , , lp, step, fee, expiry] = asConstr(decodePlutusData(hex), 0, 9);
    const [adapter] = asConstr(canceller!, 2, 1);
    const [lpPolicy, lpName] = asConstr(lp!, 0, 2);
    const [dir, amountOpt, min, killable] = asConstr(step!, 0, 4);
    const [amount] = asConstr(amountOpt!, 0, 1);
    asConstr(killable!, 1, 0);
    const [pair] = asConstr(expiry!, 0, 1);
    const [time, tip] = asList(pair!);
    const d = dir as { k: string; index: number };
    if (d.k !== "constr" || time === undefined || tip === undefined) return null;
    return { adapter: asBytes(adapter!), lpPolicy: asBytes(lpPolicy!), lpName: asBytes(lpName!), aToB: d.index === 1, amount: asInt(amount!), minimumReceive: asInt(min!), maxBatcherFee: asInt(fee!), expiry: asInt(time), tip: asInt(tip) };
  } catch {
    return null;
  }
}

/** A SundaeSwap order of ours (see core/apps/sundae/data.ts), without Lucid; null for any other shape. */
export function sundaeOrderFromCbor(hex: string): { poolIdent: string; sells: string; buys: string; amount: bigint; minimumReceive: bigint; deadline: bigint } | null {
  try {
    const [ident, owner, , , details, ext] = asConstr(decodePlutusData(hex), 0, 6);
    asConstr(owner!, 2, 1);
    const [offer, min] = asConstr(details!, 1, 2);
    const [offerPolicy, offerName, amount] = asList(offer!);
    const [minPolicy, minName, minimum] = asList(min!);
    const unit = (p: string, n: string) => (p === "" ? "lovelace" : p + n);
    return {
      poolIdent: asBytes(asConstr(ident!, 0, 1)[0]!),
      sells: unit(asBytes(offerPolicy!), asBytes(offerName!)),
      buys: unit(asBytes(minPolicy!), asBytes(minName!)),
      amount: asInt(amount!),
      minimumReceive: asInt(minimum!),
      deadline: asInt(asConstr(ext!, 0, 2)[0]!),
    };
  } catch {
    return null;
  }
}

/** The rule the public page states for a vault's app: its title, pools and slippage; null if unreadable or unknown. */
export function appSettingsFromCbor(name: string, hex: string): { title: string; pools: "any" | string[]; maxSlippageBps: bigint } | null {
  if (name === "minswap") {
    const s = minswapSettingsFromCbor(hex);
    return s && { title: "Minswap", pools: s.pools, maxSlippageBps: s.maxSlippageBps };
  }
  if (name !== "sundae") return null;
  try {
    const [scope, slip, fee, ttl] = asConstr(decodePlutusData(hex), 0, 4);
    asInt(fee!);
    asInt(ttl!);
    const pools = scope!.k === "constr" && scope!.index === 1 ? (asConstr(scope!, 1, 0), "any" as const) : asList(asConstr(scope!, 0, 1)[0]!).map(asBytes);
    return { title: "SundaeSwap", pools, maxSlippageBps: asInt(slip!) };
  } catch {
    return null;
  }
}

/** The vault's Minswap settings (`AppConfig.settings`), without Lucid; null if unreadable. */
export function minswapSettingsFromCbor(hex: string): { pools: "any" | string[]; maxSlippageBps: bigint; maxBatcherFee: bigint; maxOrderTtlMs: bigint; maxCancelTip: bigint } | null {
  try {
    const [scope, slip, fee, ttl, tip] = asConstr(decodePlutusData(hex), 0, 5);
    const pools = scope!.k === "constr" && scope!.index === 1 ? (asConstr(scope!, 1, 0), "any" as const) : asList(asConstr(scope!, 0, 1)[0]!).map(asBytes);
    return { pools, maxSlippageBps: asInt(slip!), maxBatcherFee: asInt(fee!), maxOrderTtlMs: asInt(ttl!), maxCancelTip: asInt(tip!) };
  } catch {
    return null;
  }
}
