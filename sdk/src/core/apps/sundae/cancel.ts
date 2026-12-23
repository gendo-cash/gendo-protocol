// Cancelling SundaeSwap orders of ours back to their vault, through Sundae's own `Cancel`
// (the orders' owner `AnyOf [Script(adapter), ...]` is satisfied by the adapter's
// withdraw-zero) and the adapter's `Cancel` check (cancel.ak): after the deadline anyone may
// submit it; before it, only the order's own agent (whose key signs). Everything the orders
// hold goes back in full to the vault, as treasury; the submitter's wallet pays the fee.
// (The owners can also cancel with their own keys at their threshold, without the adapter.)
import type { Assets, LucidEvolution, Script, TxSignBuilder, UTxO } from "@lucid-evolution/lucid";
import { add } from "../../assets.js";
import { fromPlutusAddress } from "../../address.js";
import { potToData } from "../../data.js";
import { LimitError } from "../../limits.js";
import { sundaeAdapter, sundaeNetwork } from "./adapter.js";
import { CANCEL, ORDER_CANCEL, orderDatumFromData } from "./data.js";
import { SUNDAE_ORDER_SCRIPT } from "./order-script.js";
import { MAX_ORDERS, cancelProblems } from "./rules.js";

export type CancelRequest = {
  /** Orders of ours, all paying the same vault. */
  orders: UTxO[];
  /** SundaeSwap's order validator: a reference UTxO holding it, or the script inline (the bundled one when absent). */
  orderScript?: { ref: UTxO } | { script: Script };
  /** The adapter's published reference script; attached inline if absent. */
  adapterRef?: UTxO;
  /** The orders' agent (key hash) cancelling before the deadline; it must sign. Absent: an expired cancel by anyone. */
  agent?: string;
  now?: number;
  /** Adversarial tests only: build what the rules refuse, to prove the chain refuses it. */
  skipPreflight?: boolean;
};

/** Up to 3 of this adapter's orders paying `vaultAddress` whose deadline has passed: what one refund tx can take. */
export async function expiredOrders(lucid: LucidEvolution, vaultAddress: string, now: number): Promise<UTxO[]> {
  const network = lucid.config().network!;
  const adapter = sundaeAdapter(network).hash;
  const due = (await lucid.utxosAt(sundaeNetwork(network).orderAddress)).filter((u) => {
    const o = u.datum ? orderDatumFromData(u.datum) : null;
    // Past the deadline by a whole slot: the first lower bound the adapter accepts has started.
    return !!o && o.owner.adapter === adapter && fromPlutusAddress(network, o.destination) === vaultAddress && lucid.slotToUnixTime(lucid.unixTimeToSlot(Number(o.deadline)) + 1) <= now;
  });
  // One cancel, one destination (address and datum): the first order's, so plain and pot refunds never mix.
  const first = due[0] ? orderDatumFromData(due[0].datum!)!.pot : undefined;
  return due.filter((u) => orderDatumFromData(u.datum!)!.pot === first).slice(0, MAX_ORDERS);
}

export async function buildCancel(lucid: LucidEvolution, req: CancelRequest): Promise<TxSignBuilder> {
  const network = lucid.config().network!;
  const adapter = sundaeAdapter(network);
  const decoded = req.orders.map((u) => {
    const order = u.datum ? orderDatumFromData(u.datum) : null;
    if (!order || order.owner.adapter !== adapter.hash) throw new LimitError("APP", `${u.txHash}#${u.outputIndex} isn't a SundaeSwap order of this adapter's`);
    return { order, value: u.assets as Record<string, bigint> };
  });
  const now = req.now ?? Date.now();
  // The lower bound the script sees (a slot's start). A minute back: a node's tip lags the wall clock, and
  // a tx whose validity hasn't started is refused. An expired cancel needs it past every deadline, so
  // when a minute back is still before one, it starts at the first slot after the last deadline.
  const slotStart = (ms: number) => lucid.slotToUnixTime(lucid.unixTimeToSlot(ms));
  const lastDeadline = decoded.reduce((m, d) => (d.order.deadline > m ? d.order.deadline : m), 0n);
  let lowerMs = slotStart(now - 60_000);
  if (!req.agent && BigInt(lowerMs) <= lastDeadline) {
    const afterDeadline = lucid.slotToUnixTime(lucid.unixTimeToSlot(Number(lastDeadline)) + 1);
    lowerMs = afterDeadline <= now ? afterDeadline : slotStart(now);
  }
  const owed: Assets = add(...req.orders.map((u) => u.assets));
  const problems = cancelProblems({ orders: decoded, lower: BigInt(lowerMs), signers: req.agent ? [req.agent] : [], refunded: owed });
  if (problems.length && !req.skipPreflight) throw new LimitError("APP", problems.join("; "));

  const home = fromPlutusAddress(network, decoded[0]!.order.destination);
  // A reinvesting order's refund goes back as its pot; the adapter checks the datum.
  const pot = decoded[0]!.order.pot;
  let b = lucid
    .newTx()
    .collectFrom(req.orders, ORDER_CANCEL)
    .withdraw(adapter.rewardAddress, 0n, CANCEL);
  b = (pot ? b.pay.ToContract(home, { kind: "inline", value: potToData(pot) }, owed) : b.pay.ToAddress(home, owed))
    .validFrom(lowerMs)
    .validTo(lowerMs + 10 * 60_000);
  const orderScript = req.orderScript ?? { script: SUNDAE_ORDER_SCRIPT };
  if ("ref" in orderScript) b = b.readFrom([orderScript.ref]);
  else b = b.attach.SpendingValidator(orderScript.script);
  if (req.adapterRef) b = b.readFrom([req.adapterRef]);
  else b = b.attach.WithdrawalValidator(adapter.script);
  if (req.agent) b = b.addSignerKey(req.agent);
  // A small collateral (well over 150% of such a tx's fee), so an agent's few-ADA UTxO covers it.
  return b.complete({ setCollateral: 2_000_000n });
}
