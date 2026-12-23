// Putting the shared scripts on a network, once, idempotent (sdk/scripts/deploy-logic.ts runs it): the three
// logics (payments, trades, owners) and the guard. For each:
//  - its reference copy at the vault's always-fail holder (the ADA it holds is locked for good), so vault txs
//    reference it instead of carrying it;
//  - its stake credential's registration: a zero withdrawal needs a registered reward account. Each allows
//    registration only (and an "always abstain" vote), so nobody can unregister it (the 2 ADA deposit stays).
import { Data, type LucidEvolution, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { findLogicRef, logicRewardAddress, type Judge } from "../core/logic.js";
import { guardScript, logicScript, refHolderAddress, type OutRef } from "../core/vault.js";

export const JUDGES: Judge[] = ["pay", "trade", "owner", "guard"];
const ALREADY_REGISTERED = /StakeKeyRegistered|already registered|ReRegistration/i;
const scriptOf = (lucid: LucidEvolution, j: Judge) => (j === "guard" ? guardScript(lucid.config().network!) : logicScript(j));

/** What's already there for script `j`: the reference copy (pinned or found at the holder) and the registration. */
export async function logicDeployment(lucid: LucidEvolution, j: Judge): Promise<{ ref: UTxO | undefined; registered: boolean }> {
  const network = lucid.config().network!;
  const ref = (await findLogicRef(lucid, network, j)) ?? (await lucid.utxosAt(refHolderAddress(network))).find((u) => u.scriptRef?.script === scriptOf(lucid, j).script);
  const { registered } = await lucid.rewardAccountAt(logicRewardAddress(network, j));
  return { ref, registered };
}

/**
 * Publish what's missing for script `j`. With `abstain`, also delegate its vote to always-abstain (its publish
 * rule allows that and nothing else); it isn't checked first, so it's sent each time. `submit` signs with the
 * selected wallet (it pays every tx) and returns the tx hash once the chain has it. Returns the reference copy's
 * out ref for LOGIC_REFS.
 */
export async function deployLogic(lucid: LucidEvolution, j: Judge, submit: (tx: TxSignBuilder) => Promise<string>, opts: { abstain?: boolean } = {}): Promise<{ ref: OutRef; registered: true; txs: string[] }> {
  const network = lucid.config().network!;
  if (network === "Mainnet") throw new Error("refusing to deploy on Mainnet (preprod MVP)");
  const script = scriptOf(lucid, j);
  const before = await logicDeployment(lucid, j);
  const txs: string[] = [];
  let ref: OutRef | undefined = before.ref && { txHash: before.ref.txHash, outputIndex: before.ref.outputIndex };
  if (!ref) {
    const hash = await submit(await lucid.newTx().pay.ToAddressWithData(refHolderAddress(network), undefined, { lovelace: 0n }, script).complete());
    txs.push(hash);
    const out = (await lucid.utxosAt(refHolderAddress(network))).find((u) => u.txHash === hash && u.scriptRef?.script === script.script);
    if (!out) throw new Error(`${j}'s reference copy isn't at the holder after ${hash}`);
    ref = { txHash: out.txHash, outputIndex: out.outputIndex };
  }
  if (!before.registered) {
    const registered = await submit(await lucid.newTx().register.Stake(logicRewardAddress(network, j)).complete()).catch((e: unknown) => {
      if (ALREADY_REGISTERED.test(String((e as Error)?.message ?? e))) return undefined;
      throw e;
    });
    if (registered) txs.push(registered);
  }
  if (opts.abstain) {
    const [copy] = await lucid.utxosByOutRef([ref]);
    const b = lucid.newTx().delegate.VoteToDRep(logicRewardAddress(network, j), { __typename: "AlwaysAbstain" }, Data.void());
    txs.push(await submit(await (copy ? b.readFrom([copy]) : b.attach.CertificateValidator(script)).complete()));
  }
  return { ref, registered: true, txs };
}
