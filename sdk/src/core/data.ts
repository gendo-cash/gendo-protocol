// Plutus data encoders and decoders mirroring onchain/lib/vault/types.ak. Hand-written so an auditor can check
// each constructor index against the Aiken source.
import { Constr, Data } from "@lucid-evolution/lucid";
import { currentLogics } from "./logic.js";
import { blake2b } from "@noble/hashes/blake2b";
import { fromHex, hexToUtf8, toHex, utf8ToHex } from "./bytes.js";

export type Hex = string;

export type Credential = { type: "Key" | "Script"; hash: Hex };
/** Aiken `cardano/address.Address`. `stake` null means no stake part. */
export type PlutusAddress = {
  payment: Credential;
  stake: Credential | { pointer: [bigint, bigint, bigint] } | null;
};

/** One DeFi app a vault has enabled. `settings` is the app's own Plutus data as CBOR hex (decoded by its SDK module). */
export type AppConfig = { name: string; adapter: Hex; orderScript: Hex; settings: string };

export type ConfigDatum = {
  /**
   * The logic scripts that judge the vault's txs (one per group of paths). Empty on vaults older than version 4.
   * Left out when writing a new config: this code's own logics.
   */
  logics?: Hex[];
  /** A switch to other logics that anyone may activate from `after` (POSIX ms); any one owner may cancel it before. */
  pending?: { logics: Hex[]; after: bigint };
  owners: Hex[];
  threshold: bigint;
  paused: boolean;
  maxTxValidityMs: bigint;
  apps: AppConfig[];
  /** How long a payment to an untrusted payee waits before anyone may release it. 0 = no hold. */
  holdMs: bigint;
};

/** A payment waiting out the hold: a plain UTxO at the vault's address, released to `payee` after `releaseAfter`. */
export type HeldDatum = {
  payee: PlutusAddress;
  /** POSIX ms: the earliest lower validity bound of a releasing tx. */
  releaseAfter: bigint;
  agent: Hex;
  allowance: Hex;
  intentHash: Hex;
  /** Lovelace the held value carries for its own release: the payee gets the value less this. */
  releaseFee: bigint;
};

export { MAX_RELEASE_FEE } from "./limits.js";
/** What the SDK puts in a held payment for its release: a release measured 0.39 ADA with the shared logic referenced, 0.67 with it inline (forwarder inline either way). */
export const RELEASE_FEE_WITH_REF = 450_000n;
export const RELEASE_FEE_INLINE = 750_000n;

export type AssetCap = { policy: Hex; name: Hex; windowCap: bigint; txCap: bigint };

export type AllowanceDatum = {
  agent: Hex;
  destinations: PlutusAddress[];
  caps: AssetCap[];
  spent: bigint[];
  windowStart: bigint;
  periodMs: bigint;
  expiresAt: bigint;
  maxFee: bigint;
  /** Names of the vault's apps this agent may trade with. */
  apps: string[];
  /** Owner setting: what its swaps earn comes back to it (mission pots) instead of the treasury. */
  reinvest: boolean;
};

/** A UTxO of proceeds waiting to return to an allowance: no vault token, at the vault, naming it. */
export type PotDatum = { allowance: Hex };

export type SpendRedeemer =
  | { kind: "AgentSpend"; intentHash: Hex }
  | { kind: "CoSignedSpend"; intentHash: Hex }
  | { kind: "OwnerManage" }
  | { kind: "AgentTrade"; intentHash: Hex }
  | { kind: "Release" }
  | { kind: "Cancel" }
  | { kind: "Absorb" }
  /** The guard's paths (never a logic's): the owners' override, and switching logics. */
  | { kind: "OwnerOverride" }
  | { kind: "CancelUpgrade" }
  | { kind: "ActivateUpgrade" };

export type MintRedeemer = "InitConfig" | "ManageAllowances";


// Aiken Bool: False = Constr 0, True = Constr 1.
const bool = (b: boolean) => new Constr(b ? 1 : 0, []);
// Aiken Option: Some = Constr 0 [x], None = Constr 1 [].
const some = (x: Data) => new Constr(0, [x]);
const none = () => new Constr(1, []);
// Credential: VerificationKey = Constr 0, Script = Constr 1.
const credential = (c: Credential) => new Constr(c.type === "Key" ? 0 : 1, [c.hash]);

export function addressToData(a: PlutusAddress): Constr<Data> {
  let stake: Data;
  if (a.stake === null) stake = none();
  else if ("pointer" in a.stake) stake = some(new Constr(1, [...a.stake.pointer]));
  else stake = some(new Constr(0, [credential(a.stake)])); // Referenced: Inline = Constr 0
  return new Constr(0, [credential(a.payment), stake]);
}

function credentialFromData(d: Data): Credential {
  const c = d as Constr<Data>;
  return { type: c.index === 0 ? "Key" : "Script", hash: c.fields[0] as string };
}

export function addressFromData(d: Data): PlutusAddress {
  const c = d as Constr<Data>;
  const stakeOpt = c.fields[1] as Constr<Data>;
  let stake: PlutusAddress["stake"] = null;
  if (stakeOpt.index === 0) {
    const ref = stakeOpt.fields[0] as Constr<Data>;
    stake =
      ref.index === 0
        ? credentialFromData(ref.fields[0]!)
        : { pointer: ref.fields as unknown as [bigint, bigint, bigint] };
  }
  return { payment: credentialFromData(c.fields[0]!), stake };
}


const appToData = (a: AppConfig) => new Constr(0, [utf8ToHex(a.name), a.adapter, a.orderScript, Data.from(a.settings)]);

export function configToData(c: ConfigDatum): string {
  const pending = c.pending ? some(new Constr(0, [c.pending.logics, c.pending.after])) : none();
  return Data.to(new Constr(0, [c.logics ?? currentLogics(), pending, c.owners, c.threshold, bool(c.paused), c.maxTxValidityMs, c.apps.map(appToData), c.holdMs]));
}

export function configFromData(cbor: string): ConfigDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 8) throw new Error("not a ConfigDatum");
  const [logics, pending, ...rest] = c.fields;
  const p = pending as Constr<Data>;
  const switch_ = p.index === 0 ? (p.fields[0] as Constr<Data>).fields : undefined;
  return {
    logics: logics as string[],
    ...(switch_ ? { pending: { logics: switch_[0] as string[], after: switch_[1] as bigint } } : {}),
    ...configFromFields(rest),
  };
}

/** The fields every config version shares, in order: owners, threshold, paused, max validity, apps, hold. */
export function configFromFields(fields: Data[]): Omit<ConfigDatum, "logics" | "pending"> {
  if (fields.length !== 6) throw new Error("not a ConfigDatum");
  const [owners, threshold, paused, maxTx, apps, holdMs] = fields;
  return {
    owners: owners as string[],
    threshold: threshold as bigint,
    paused: (paused as Constr<Data>).index === 1,
    maxTxValidityMs: maxTx as bigint,
    apps: (apps as Constr<Data>[]).map((a) => ({
      name: hexToUtf8(a.fields[0] as string),
      adapter: a.fields[1] as string,
      orderScript: a.fields[2] as string,
      settings: Data.to(a.fields[3]!),
    })),
    holdMs: holdMs as bigint,
  };
}

export function heldToData(h: HeldDatum): string {
  return Data.to(new Constr(0, [addressToData(h.payee), h.releaseAfter, h.agent, h.allowance, h.intentHash, h.releaseFee]));
}

/** Throws on anything that is not a well-typed HeldDatum. */
export function heldFromData(cbor: string): HeldDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 6) throw new Error("not a HeldDatum");
  const [payee, releaseAfter, agent, allowance, intentHash, releaseFee] = c.fields;
  if (typeof releaseAfter !== "bigint" || typeof agent !== "string" || typeof allowance !== "string" || typeof intentHash !== "string" || typeof releaseFee !== "bigint")
    throw new Error("not a HeldDatum");
  return { payee: addressFromData(payee!), releaseAfter, agent, allowance, intentHash, releaseFee };
}

const capToData = (c: AssetCap) => new Constr(0, [c.policy, c.name, c.windowCap, c.txCap]);

export function allowanceToPlutus(a: AllowanceDatum): Constr<Data> {
  return new Constr(0, [
    a.agent,
    a.destinations.map(addressToData),
    a.caps.map(capToData),
    a.spent,
    a.windowStart,
    a.periodMs,
    a.expiresAt,
    a.maxFee,
    a.apps.map(utf8ToHex),
    bool(a.reinvest),
  ]);
}

export function allowanceToData(a: AllowanceDatum): string {
  return Data.to(allowanceToPlutus(a));
}

/**
 * Throws on anything that is not a well-typed AllowanceDatum. Nine fields is the datum from before
 * `reinvest` (vault versions 2 and 3): read with reinvest off, so old vaults still decode for their move.
 */
export function allowanceFromData(cbor: string): AllowanceDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || (c.fields.length !== 9 && c.fields.length !== 10))
    throw new Error("not an AllowanceDatum");
  const [agent, dests, caps, spent, ws, period, exp, maxFee, apps, reinvest] = c.fields;
  return {
    agent: agent as string,
    destinations: (dests as Data[]).map(addressFromData),
    caps: (caps as Constr<Data>[]).map((x) => ({
      policy: x.fields[0] as string,
      name: x.fields[1] as string,
      windowCap: x.fields[2] as bigint,
      txCap: x.fields[3] as bigint,
    })),
    spent: spent as bigint[],
    windowStart: ws as bigint,
    periodMs: period as bigint,
    expiresAt: exp as bigint,
    maxFee: maxFee as bigint,
    apps: (apps as string[]).map(hexToUtf8),
    reinvest: (reinvest as Constr<Data> | undefined)?.index === 1,
  };
}

/** The inline pot datum (`PotDatum { allowance }`, Constr 0, one field: the allowance token's name). */
export const potToData = (allowance: Hex): string => Data.to(new Constr(0, [allowance]));

/** Throws on anything that is not a PotDatum: one bytes field of an allowance token's length (28 bytes). */
export function potFromData(cbor: string): PotDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 1 || typeof c.fields[0] !== "string" || c.fields[0].length !== 56) throw new Error("not a PotDatum");
  return { allowance: c.fields[0] };
}

/** What a datum-hash pot carries: `blake2b-256` of the pot datum's bytes, as the ledger and Minswap's `EODDatumHash` name it. */
export const potDatumHash = (allowance: Hex): Hex => toHex(blake2b(fromHex(potToData(allowance)), { dkLen: 32 }));


export function spendRedeemer(r: SpendRedeemer): string {
  switch (r.kind) {
    case "AgentSpend":
      return Data.to(new Constr(0, [r.intentHash]));
    case "CoSignedSpend":
      return Data.to(new Constr(1, [r.intentHash]));
    case "OwnerManage":
      return Data.to(new Constr(2, []));
    case "AgentTrade":
      return Data.to(new Constr(3, [r.intentHash]));
    case "Release":
      return Data.to(new Constr(4, []));
    case "Cancel":
      return Data.to(new Constr(5, []));
    case "Absorb":
      return Data.to(new Constr(6, []));
    case "OwnerOverride":
      return Data.to(new Constr(7, []));
    case "CancelUpgrade":
      return Data.to(new Constr(8, []));
    case "ActivateUpgrade":
      return Data.to(new Constr(9, []));
  }
}

export function mintRedeemer(r: MintRedeemer): string {
  return Data.to(new Constr(r === "InitConfig" ? 0 : 1, []));
}

export function outRefToData(txHash: Hex, index: number): Constr<Data> {
  return new Constr(0, [txHash, BigInt(index)]);
}
