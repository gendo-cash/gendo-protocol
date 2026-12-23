// Fail-closed assertions on every tx the SDK builds, before anyone signs. They catch library drift (Lucid adding
// an input or picking other collateral), not attackers: the validator is the security boundary.
import { CML, getAddressDetails, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { heldFromData } from "./data.js";
import { logicRedeemer } from "./logic.js";

export class GuardError extends Error {}

const refOf = (i: CML.TransactionInput) => `${i.transaction_id().to_hex()}#${i.index()}`;

export function bodyOf(tx: TxSignBuilder | string): CML.TransactionBody {
  const t = typeof tx === "string" ? CML.Transaction.from_cbor_hex(tx) : tx.toTransaction();
  return t.body();
}

/** Agent path: the allowance is the only input; collateral is exactly the chosen UTxO. */
export function assertAgentShape(
  tx: TxSignBuilder | string,
  allowance: UTxO,
  collateral: UTxO,
  expect: {
    outputs: number;
    fee: bigint;
    /** Exactly these zero withdrawals: the shared logic's, plus the app adapter's on a trade. */
    withdrawals: string[];
    /** Held payments: these outputs sit at the vault address with an inline HeldDatum. */
    held?: { address: string; outputs: number[] };
  },
) {
  const body = bodyOf(tx);
  const inputs = body.inputs();
  if (inputs.len() !== 1 || refOf(inputs.get(0)) !== `${allowance.txHash}#${allowance.outputIndex}`)
    throw new GuardError("agent tx must spend exactly the allowance UTxO");
  const col = body.collateral_inputs();
  if (!col || col.len() !== 1 || refOf(col.get(0)) !== `${collateral.txHash}#${collateral.outputIndex}`)
    throw new GuardError("collateral is not exactly the chosen UTxO");
  if (body.outputs().len() !== expect.outputs)
    throw new GuardError(`expected ${expect.outputs} outputs, got ${body.outputs().len()} (unexpected change output?)`);
  if (body.fee() !== expect.fee) throw new GuardError(`fee ${body.fee()} != planned ${expect.fee}`);
  if (body.mint()) throw new GuardError("agent tx must not mint");
  const wd = withdrawalsProblem(body, expect.withdrawals);
  if (wd) throw new GuardError(`agent tx: ${wd}`);
  if (body.certs()) throw new GuardError("agent tx must not carry certificates");
  for (const i of expect.held?.outputs ?? []) {
    const o = body.outputs().get(i);
    const datum = o.datum()?.as_datum()?.to_cbor_hex();
    if (o.address().to_bech32() !== expect.held!.address || !datum) throw new GuardError(`output ${i} is not a held payment at the vault`);
    try {
      heldFromData(datum);
    } catch {
      throw new GuardError(`output ${i} does not carry a HeldDatum`);
    }
  }
  assertTestnetOutputs(body);
}

/**
 * Unless the body's withdrawals are exactly these reward accounts (bech32), each of zero, what's
 * wrong. Every vault tx withdraws zero from the shared logic; a trade also from its app's adapter.
 */
export function withdrawalsProblem(body: CML.TransactionBody, expected: string[]): string | undefined {
  const wd = body.withdrawals();
  const keys = wd?.keys();
  const got: string[] = [];
  for (let i = 0; keys && i < keys.len(); i++) {
    if (wd!.get(keys.get(i)) !== 0n) return "a withdrawal isn't zero";
    got.push(keys.get(i).to_address().to_bech32());
  }
  const want = [...new Set(expected)].sort();
  if (got.length !== want.length || [...got].sort().some((a, i) => a !== want[i]))
    return `withdrawals must be exactly ${want.length ? want.join(" and ") : "none"}, each zero`;
  return undefined;
}

/** The tx's withdrawals (bech32) in the ledger's order, which redeemer indices count: script credentials before key ones, each by hash. */
export function withdrawalsInLedgerOrder(body: CML.TransactionBody): string[] {
  const keys = body.withdrawals()?.keys();
  const order: { addr: string; key: string }[] = [];
  for (let i = 0; keys && i < keys.len(); i++) {
    const cred = keys.get(i).payment();
    const script = cred.as_script()?.to_hex();
    order.push({ addr: keys.get(i).to_address().to_bech32(), key: script ? `0${script}` : `1${cred.as_pub_key()!.to_hex()}` });
  }
  return order.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((o) => o.addr);
}

/** The redeemer the tx gives the withdrawal from `reward` (CBOR), if any. */
export function withdrawalRedeemer(tx: CML.Transaction, reward: string): string | undefined {
  const index = withdrawalsInLedgerOrder(tx.body()).indexOf(reward);
  if (index < 0) return undefined;
  const reds = tx.witness_set().redeemers();
  const map = reds?.as_map_redeemer_key_to_redeemer_val();
  for (let i = 0; map && i < map.keys().len(); i++) {
    const key = map.keys().get(i);
    if (key.tag() === CML.RedeemerTag.Reward && key.index() === BigInt(index)) return map.get(key)!.data().to_cbor_hex();
  }
  const legacy = reds?.as_arr_legacy_redeemer();
  for (let i = 0; legacy && i < legacy.len(); i++)
    if (legacy.get(i).tag() === CML.RedeemerTag.Reward && legacy.get(i).index() === BigInt(index)) return legacy.get(i).data().to_cbor_hex();
  return undefined;
}

/** Unless the shared logic's withdrawal (from `logicReward`) runs it for vault `vaultHash`, what's wrong. */
export function logicRedeemerProblem(tx: CML.Transaction, logicReward: string, vaultHash: string): string | undefined {
  const r = withdrawalRedeemer(tx, logicReward);
  if (r === undefined) return "the shared logic's withdrawal has no redeemer";
  return r === logicRedeemer(vaultHash) ? undefined : "the shared logic's redeemer names another vault";
}

/** Every output address is a testnet address. */
export function assertTestnetOutputs(body: CML.TransactionBody) {
  const outs = body.outputs();
  for (let i = 0; i < outs.len(); i++) {
    const addr = outs.get(i).address().to_bech32();
    if (getAddressDetails(addr).networkId !== 0) throw new GuardError(`output ${i} is not a testnet address`);
  }
  const nid = body.network_id();
  if (nid && nid.network() !== 0n) throw new GuardError("tx network id is not testnet");
}
