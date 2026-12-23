//// Test-only: every vault path called the way the ledger calls it with the
//// shared logic. The tx carries the logic's zero withdrawal for `vault` and
//// a redeemer for the own input and every other input of `vault`; the path
//// passes when the forwarder's rule and the logic both do. Same names and
//// arguments as the handlers, so a handler test runs through the logic by
//// importing from here. Nothing here reaches a compiled script.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Script}
use cardano/transaction.{
  Input, Mint, OutputReference, ScriptPurpose, Spend, Transaction,
}
use vault/fixtures.{logic_hash, with_logic}
use vault/forwarder
use vault/logic
use vault/types.{
  Absorb, AgentSpend, AgentTrade, Cancel, CoSignedSpend, InitConfig,
  ManageAllowances, MintRedeemer, OwnerManage, Release, SpendRedeemer,
}

/// `redeemer` on the own input and on every other input of `vault`.
fn spend_redeemers(
  own: Input,
  vault: ScriptHash,
  redeemer: SpendRedeemer,
  tx: Transaction,
) -> Pairs<ScriptPurpose, Data> {
  let r: Data = redeemer
  let others =
    list.filter(
      tx.inputs,
      fn(i) {
        i.output.address.payment_credential == Script(vault) && i.output_reference != own.output_reference
      },
    )
  [
    Pair(Spend(own.output_reference), r),
    ..list.map(others, fn(i) { Pair(Spend(i.output_reference), r) })
  ]
}

pub fn spends(
  own: Input,
  vault: ScriptHash,
  redeemer: SpendRedeemer,
  tx: Transaction,
) -> Bool {
  let t = with_logic(tx, vault, spend_redeemers(own, vault, redeemer, tx))
  forwarder.runs_logic(vault, [logic_hash], t) && run(vault, t)
}

/// Whichever of the split logics accepts the tx (each refuses the others' paths).
pub fn run(vault: ScriptHash, t: Transaction) -> Bool {
  or {
    logic.run_owner(vault, t),
    logic.run_pay(vault, logic_hash, t),
    logic.run_trade(vault, logic_hash, t),
  }
}

pub fn mints(
  seed: OutputReference,
  vault: ScriptHash,
  redeemer: MintRedeemer,
  tx: Transaction,
) -> Bool {
  let r: Data = redeemer
  let t = with_logic(tx, vault, [Pair(Mint(vault), r)])
  forwarder.mint(seed, fixtures.guard_hash, redeemer, vault, t) && run(vault, t)
}

pub fn agent_spend(own: Input, vault: ScriptHash, intent_hash: ByteArray, tx: Transaction) -> Bool {
  spends(own, vault, AgentSpend { intent_hash }, tx)
}

pub fn agent_trade(own: Input, vault: ScriptHash, intent_hash: ByteArray, tx: Transaction) -> Bool {
  spends(own, vault, AgentTrade { intent_hash }, tx)
}

pub fn co_signed_spend(own: Input, vault: ScriptHash, intent_hash: ByteArray, tx: Transaction) -> Bool {
  spends(own, vault, CoSignedSpend { intent_hash }, tx)
}

pub fn owner_manage(own: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  spends(own, vault, OwnerManage, tx)
}

pub fn release(own: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  spends(own, vault, Release, tx)
}

pub fn cancel(own: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  spends(own, vault, Cancel, tx)
}

pub fn absorb(own: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  spends(own, vault, Absorb, tx)
}

pub fn init_config(seed: OutputReference, vault: ScriptHash, tx: Transaction) -> Bool {
  mints(seed, vault, InitConfig, tx)
}

/// The seed is irrelevant to `ManageAllowances`.
pub fn manage_allowances(vault: ScriptHash, tx: Transaction) -> Bool {
  mints(
    OutputReference { transaction_id: #"", output_index: 0 },
    vault,
    ManageAllowances,
    tx,
  )
}
