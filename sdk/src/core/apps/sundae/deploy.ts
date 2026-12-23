// Putting the SundaeSwap adapter on a network, idempotent:
//  - publishes the adapter as a reference script at the vault's always-fail holder (its ADA is locked for good);
//  - registers the adapter's stake credential (withdraw-zero needs it; the deposit can't be reclaimed:
//    the adapter never allows unregistering);
//  - optionally delegates the credential's vote to always-abstain (the only delegation the adapter allows).
// Used by sdk/scripts/deploy-sundae-adapter.ts (preprod) and tested in the emulator.
import { Data, type LucidEvolution, type Network, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { refHolderAddress } from "../../vault.js";
import { sundaeAdapter } from "./adapter.js";

export type AdapterStatus = { hash: string; rewardAddress: string; ref?: UTxO; registered: boolean };

/** Where the adapter stands: its reference copy at the holder (if published) and whether its credential is registered. */
export async function adapterStatus(lucid: LucidEvolution, network: Network, registered: (rewardAddress: string) => Promise<boolean>): Promise<AdapterStatus> {
  const adapter = sundaeAdapter(network);
  const ref = (await lucid.utxosAt(refHolderAddress(network))).find((u) => u.scriptRef?.script === adapter.script.script);
  return { hash: adapter.hash, rewardAddress: adapter.rewardAddress, ref, registered: await registered(adapter.rewardAddress) };
}

/** Publish and register what's missing; `abstain` also delegates the vote to always-abstain. Returns the reference's out ref. */
export async function deployAdapter(
  lucid: LucidEvolution,
  network: Network,
  opts: { registered: (rewardAddress: string) => Promise<boolean>; submit: (tx: TxSignBuilder) => Promise<string>; abstain?: boolean },
): Promise<{ ref: string; published?: string; registered?: string; abstained?: string }> {
  const adapter = sundaeAdapter(network);
  const before = await adapterStatus(lucid, network, opts.registered);
  const out: { ref: string; published?: string; registered?: string; abstained?: string } = { ref: "" };
  let ref = before.ref;
  if (!ref) {
    out.published = await opts.submit(await lucid.newTx().pay.ToAddressWithData(refHolderAddress(network), undefined, { lovelace: 0n }, adapter.script).complete());
    ref = (await lucid.utxosAt(refHolderAddress(network))).find((u) => u.txHash === out.published && u.scriptRef?.script === adapter.script.script);
    if (!ref) throw new Error(`published ${out.published}, but the reference copy isn't visible yet; run again`);
  }
  out.ref = `${ref.txHash}#${ref.outputIndex}`;
  if (!before.registered) out.registered = await opts.submit(await lucid.newTx().register.Stake(adapter.rewardAddress).complete());
  if (opts.abstain)
    out.abstained = await opts.submit(await lucid.newTx().delegate.VoteToDRep(adapter.rewardAddress, { __typename: "AlwaysAbstain" }, Data.void()).readFrom([ref]).complete());
  return out;
}
