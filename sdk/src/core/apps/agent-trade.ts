// The agent-trade transaction every app shares: the allowance spent with `AgentTrade`, the adapter's
// withdraw-zero, the orders and the continuing output. Everything that leaves the allowance counts against
// the caps. Each app builds its orders; this builds the tx around them.
import { type Assets, type Script, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { add, sub } from "../assets.js";
import { computeNext, feeRoom, validity, type SpendRequest } from "../agent.js";
import { estimateMinFee } from "../chain.js";
import { allowanceToData, spendRedeemer, type AllowanceDatum } from "../data.js";
import { assertAgentShape } from "../guards.js";
import { INTENT_LABEL, intentHash, intentMetadata, type Intent } from "../intent.js";
import { LimitError } from "../limits.js";
import { logicRefBytes, logicRewardAddress, resolveLogicRef, withLogic } from "../logic.js";

export type TradeOrderOutput = { address: string; datum: string; value: Assets };

export async function buildTradeTx(
  req: Omit<SpendRequest, "payments"> & { adapterRef?: UTxO },
  p: {
    adapter: { script: Script; rewardAddress: string };
    /** The adapter's withdraw redeemer (CBOR). */
    redeemer: string;
    orders: TradeOrderOutput[];
    /** Reference inputs besides the vault's and the adapter's reference scripts (config, pools). */
    refs: UTxO[];
    intent: Intent;
    v: ReturnType<typeof validity>;
  },
): Promise<{ tx: TxSignBuilder; fee: bigint; next: AllowanceDatum }> {
  const { lucid, vault, allowance, collateral } = req;
  const { adapter, v } = p;
  const outflow = add(...p.orders.map((o) => o.value));
  const refs = [...p.refs, ...(req.refScript ? [req.refScript] : []), ...(req.adapterRef ? [req.adapterRef] : [])];
  // The shared logic runs alongside the adapter: two zero withdrawals.
  const logicRef = await resolveLogicRef(lucid, "trade", req.logicRef);

  const buildOnce = async (fee: bigint) => {
    const delta = add(outflow, { lovelace: fee });
    const next = computeNext(req, delta, fee, v.lower, v.upper, []);
    let b = lucid
      .newTx()
      .collectFrom([allowance.utxo], spendRedeemer({ kind: "AgentTrade", intentHash: intentHash(p.intent) }))
      .readFrom(refs)
      .withdraw(adapter.rewardAddress, 0n, p.redeemer);
    for (const o of p.orders) b = b.pay.ToContract(o.address, { kind: "inline", value: o.datum }, o.value);
    b = b
      .pay.ToContract(vault.address, { kind: "inline", value: allowanceToData(next) }, sub(allowance.utxo.assets, delta))
      .addSignerKey(allowance.datum.agent)
      .validFrom(v.lowerMs)
      .validTo(v.ttlMs)
      .attachMetadata(INTENT_LABEL, intentMetadata(p.intent));
    if (!req.refScript) b = b.attach.SpendingValidator(vault.script);
    if (!req.adapterRef) b = b.attach.WithdrawalValidator(adapter.script);
    b = withLogic(b, vault, "trade", logicRef);
    // Lucid evaluates the scripts on a draft whose fee is its own estimate, paying any surplus to a
    // change output; the logic refuses that extra output. Pinning the fee keeps the draft exact.
    b = b.setMinFee(fee);
    const tx = await b.complete({ coinSelection: false, presetWalletInputs: [collateral], includeLeftoverLovelaceAsFee: true, setCollateral: (fee * 3n) / 2n + 1n });
    return { tx, next };
  };

  // Two passes, as for payments: measure, then rebuild with the ledger minimum + margin,
  // never probing with a fee the caps can't hold.
  const room = req.skipPreflight ? undefined : feeRoom(req, [], v, outflow);
  let probeFee = room === undefined ? 600_000n : room.fee < 600_000n ? room.fee : 600_000n;
  let probe: Awaited<ReturnType<typeof buildOnce>> | undefined;
  for (let i = 0; i < 4 && !probe; i++) {
    try {
      probe = await buildOnce(probeFee);
    } catch (e) {
      if (e instanceof LimitError) throw e;
      // A script refused it: a bigger fee won't help, and retrying would bury the real reason.
      if (/failed script execution/.test(String((e as Error)?.message ?? e))) throw e;
      if (room && probeFee >= room.fee) throw new LimitError(room.code, `no room for the fee: at most ${room.fee} lovelace fits under the ${room.code} limit`);
      if (i === 3) throw e;
      probeFee = room === undefined ? probeFee * 2n : (probeFee * 2n < room.fee ? probeFee * 2n : room.fee);
    }
  }
  const refBytes = (req.refScript ? vault.script.script.length / 2 : 0) + (req.adapterRef ? adapter.script.script.length / 2 : 0) + logicRefBytes(vault.network, "trade", logicRef);
  let fee = (estimateMinFee(lucid, probe!.tx, 1, refBytes) * 103n) / 100n + 2_000n;
  if (!req.skipPreflight && fee > allowance.datum.maxFee) throw new LimitError("FEE", `required fee ${fee} > max_fee ${allowance.datum.maxFee}`);
  let built = await buildOnce(fee);
  const min = estimateMinFee(lucid, built.tx, 1, refBytes);
  if (min > fee) {
    fee = (min * 103n) / 100n + 2_000n;
    built = await buildOnce(fee);
  }
  assertAgentShape(built.tx, allowance.utxo, collateral, { outputs: p.orders.length + 1, fee, withdrawals: [logicRewardAddress(vault.network, "trade"), adapter.rewardAddress] });
  return { tx: built.tx, fee, next: built.next };
}
