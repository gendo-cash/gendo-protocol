// SundaeSwap V3 Plutus data, mirroring onchain/lib/apps/sundae/types.ak (vendored from
// sundae-contracts@be33466b and aicone's MultisigScript). Constructor indices are Sundae's;
// an order Sundae's validators can't decode is stuck forever, so every shape here is checked
// against golden CBOR from Aiken and against Sundae's own order validator
// (test/emulator/sundae-compat.test.ts).
import { Constr, Data } from "@lucid-evolution/lucid";
import { addressFromData, addressToData, type Hex, type PlutusAddress } from "../../data.js";

/** The vault's rules for SundaeSwap (`AppConfig.settings`). */
export type SundaeSettings = {
  /** "any" genuine SundaeSwap pool, or only these, by pool ident (hex). */
  pools: "any" | Hex[];
  maxSlippageBps: bigint;
  /** The most protocol fee an order may allow (lovelace). */
  maxProtocolFee: bigint;
  maxOrderTtlMs: bigint;
};

export type SundaeAsset = { policy: Hex; name: Hex };

/** The only order shape gendo places: a Swap of a stated amount, owned by the adapter or the owners, paying the vault. */
export type SundaeOrder = {
  poolIdent: Hex;
  /** `AnyOf [Script(adapter), AtLeast(threshold, [Signature(owner), ...])]`, owners in the config's order. */
  owner: { adapter: Hex; owners: Hex[]; threshold: bigint };
  maxProtocolFee: bigint;
  /** `Fixed { address, NoDatum }` (treasury) or `Fixed { address, InlineDatum(PotDatum) }` when `pot` is set: the vault's canonical address. */
  destination: PlutusAddress;
  offer: SundaeAsset & { amount: bigint };
  minReceived: SundaeAsset & { amount: bigint };
  /** POSIX ms: after it anyone may cancel the order back to the vault; before it, its own agent. */
  deadline: bigint;
  agent: Hex;
  /** A reinvesting allowance's name: the proceeds come back as its pot, inline. Absent: treasury, no datum. */
  pot?: Hex;
};

export type SundaePool = {
  identifier: Hex;
  assetA: SundaeAsset;
  assetB: SundaeAsset;
  circulatingLp: bigint;
  /** Per 10,000, charged when the order gives asset A. */
  bidFee: bigint;
  /** Per 10,000, charged when the order gives asset B. */
  askFee: bigint;
  marketOpen: bigint;
  /** Lovelace the pool UTxO holds on top of its ADA reserve. */
  protocolFees: bigint;
};

// MultisigScript
const SIGNATURE = 0;
const ANY_OF = 2;
const AT_LEAST = 3;
const SCRIPT = 6;
// Order details
const SWAP = 1;
// Pools
const ONLY_POOLS = 0;
const ANY_POOL = 1;

const some = (d: Data) => new Constr(0, [d]);
const NONE = () => new Constr(1, []);
const NO_DATUM = () => new Constr(0, []);
const INLINE_DATUM = 2;

/** The adapter's withdraw redeemers. */
export const PLACE = Data.to(new Constr(0, []));
export const CANCEL = Data.to(new Constr(1, []));
/** Sundae's order spend redeemer `Cancel` (`OrderRedeemer { Scoop | Cancel }`). */
export const ORDER_CANCEL = Data.to(new Constr(1, []));

export function settingsToData(s: SundaeSettings): string {
  const pools = s.pools === "any" ? new Constr(ANY_POOL, []) : new Constr(ONLY_POOLS, [s.pools]);
  return Data.to(new Constr(0, [pools, s.maxSlippageBps, s.maxProtocolFee, s.maxOrderTtlMs]));
}

const isConstr = (d: unknown, index: number, n: number): d is Constr<Data> =>
  d instanceof Constr && d.index === index && d.fields.length === n;
const isInt = (d: unknown): d is bigint => typeof d === "bigint";
const isBytes = (d: unknown): d is string => typeof d === "string";

export function settingsFromData(cbor: string): SundaeSettings {
  const c = Data.from(cbor);
  if (!isConstr(c, 0, 4)) throw new Error("not SundaeSwap settings");
  const [scope, slip, fee, ttl] = c.fields;
  if (!(scope instanceof Constr) || scope.index > ANY_POOL || !isInt(slip) || !isInt(fee) || !isInt(ttl)) throw new Error("not SundaeSwap settings");
  let pools: SundaeSettings["pools"] = "any";
  if (scope.index === ONLY_POOLS) {
    const ids = scope.fields[0];
    if (scope.fields.length !== 1 || !Array.isArray(ids) || !ids.every(isBytes)) throw new Error("not SundaeSwap settings");
    pools = ids;
  } else if (scope.fields.length !== 0) throw new Error("not SundaeSwap settings");
  return { pools, maxSlippageBps: slip, maxProtocolFee: fee, maxOrderTtlMs: ttl };
}

const singleton = (a: SundaeAsset & { amount: bigint }) => [a.policy, a.name, a.amount];

/** The order's owner as Plutus data (what the adapter compares each order's owner to). */
export function ownerToData(o: SundaeOrder["owner"]): Constr<Data> {
  return new Constr(ANY_OF, [[
    new Constr(SCRIPT, [o.adapter]),
    new Constr(AT_LEAST, [o.threshold, o.owners.map((k) => new Constr(SIGNATURE, [k]))]),
  ]]);
}

export function orderDatumToData(o: SundaeOrder): string {
  return Data.to(
    new Constr(0, [
      some(o.poolIdent),
      ownerToData(o.owner),
      o.maxProtocolFee,
      new Constr(0, [addressToData(o.destination), o.pot ? new Constr(INLINE_DATUM, [new Constr(0, [o.pot])]) : NO_DATUM()]), // Fixed { address, NoDatum | InlineDatum(PotDatum) }
      // SingletonValue triples are Aiken tuples: Plutus lists.
      new Constr(SWAP, [singleton(o.offer), singleton(o.minReceived)]),
      new Constr(0, [o.deadline, o.agent]),
    ]),
  );
}

function singletonFrom(d: Data | undefined): (SundaeAsset & { amount: bigint }) | null {
  if (!Array.isArray(d) || d.length !== 3) return null;
  const [policy, name, amount] = d;
  return isBytes(policy) && isBytes(name) && isInt(amount) ? { policy, name, amount } : null;
}

function ownerFrom(d: Data | undefined): SundaeOrder["owner"] | null {
  if (!isConstr(d, ANY_OF, 1) || !Array.isArray(d.fields[0]) || d.fields[0].length !== 2) return null;
  const [script, atLeast] = d.fields[0] as Data[];
  if (!isConstr(script, SCRIPT, 1) || !isBytes(script.fields[0])) return null;
  if (!isConstr(atLeast, AT_LEAST, 2) || !isInt(atLeast.fields[0]) || !Array.isArray(atLeast.fields[1])) return null;
  const owners: Hex[] = [];
  for (const s of atLeast.fields[1] as Data[]) {
    if (!isConstr(s, SIGNATURE, 1) || !isBytes(s.fields[0])) return null;
    owners.push(s.fields[0]);
  }
  return { adapter: script.fields[0], owners, threshold: atLeast.fields[0] };
}

/** One of our orders, or null for any other shape (another owner, `Self`, a datum on the destination other than a pot's, not a Swap, ...). */
export function orderDatumFromData(cbor: string): SundaeOrder | null {
  try {
    const c = Data.from(cbor);
    if (!isConstr(c, 0, 6)) return null;
    const [ident, ownerD, fee, dest, details, ext] = c.fields;
    if (!isConstr(ident, 0, 1) || !isBytes(ident.fields[0]) || !isInt(fee)) return null;
    const owner = ownerFrom(ownerD);
    if (!owner) return null;
    if (!isConstr(dest, 0, 2)) return null;
    const datum = dest.fields[1];
    const potName = isConstr(datum, INLINE_DATUM, 1) && isConstr(datum.fields[0], 0, 1) && isBytes(datum.fields[0].fields[0]) ? datum.fields[0].fields[0] : undefined;
    if (!isConstr(datum, 0, 0) && potName === undefined) return null;
    if (!isConstr(details, SWAP, 2)) return null;
    const offer = singletonFrom(details.fields[0]);
    const minReceived = singletonFrom(details.fields[1]);
    if (!offer || !minReceived) return null;
    if (!isConstr(ext, 0, 2) || !isInt(ext.fields[0]) || !isBytes(ext.fields[1])) return null;
    return {
      poolIdent: ident.fields[0],
      owner,
      maxProtocolFee: fee,
      destination: addressFromData(dest.fields[0]!),
      offer,
      minReceived,
      deadline: ext.fields[0],
      agent: ext.fields[1],
      ...(potName ? { pot: potName } : {}),
    };
  } catch {
    return null;
  }
}

function assetFrom(d: Data | undefined): SundaeAsset {
  if (!Array.isArray(d) || d.length !== 2 || !isBytes(d[0]) || !isBytes(d[1])) throw new Error("bad asset");
  return { policy: d[0], name: d[1] };
}

export function poolDatumFromData(cbor: string): SundaePool {
  const c = Data.from(cbor);
  if (!isConstr(c, 0, 8)) throw new Error("not a SundaeSwap pool datum");
  const [identifier, assets, lp, bid, ask, , open, fees] = c.fields;
  if (!isBytes(identifier) || !Array.isArray(assets) || assets.length !== 2) throw new Error("not a SundaeSwap pool datum");
  if (![lp, bid, ask, open, fees].every(isInt)) throw new Error("not a SundaeSwap pool datum");
  return {
    identifier,
    assetA: assetFrom(assets[0]),
    assetB: assetFrom(assets[1]),
    circulatingLp: lp as bigint,
    bidFee: bid as bigint,
    askFee: ask as bigint,
    marketOpen: open as bigint,
    protocolFees: fees as bigint,
  };
}

/** A pool datum (fee manager None), for emulator fixtures and tests (gendo never writes pools elsewhere). */
export function poolDatumToData(p: SundaePool): string {
  return Data.to(
    new Constr(0, [
      p.identifier,
      [[p.assetA.policy, p.assetA.name], [p.assetB.policy, p.assetB.name]],
      p.circulatingLp,
      p.bidFee,
      p.askFee,
      NONE(),
      p.marketOpen,
      p.protocolFees,
    ]),
  );
}
