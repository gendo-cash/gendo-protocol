use cardano/address.{Script}
use cardano/transaction.{Input, Transaction, Withdraw}
use vault/fixtures.{
  ada, guard_hash, cfg_2_of_3, config_input, config_output, logic_hash, other_script, out_ref, plain_output, treasury_input, tx,
  vault, wallet, owner_a, with_logic,
}
use vault/forwarder.{mint, runs_logic}
use vault/types.{InitConfig, LogicRedeemer, ManageAllowances}

fn spent() -> Transaction {
  tx([treasury_input(1, 100)], [], [], [])
}

fn seeded() -> Transaction {
  let seed =
    Input { output_reference: out_ref(0), output: plain_output(wallet(owner_a), ada(5)) }
  tx([seed], [], [config_output(cfg_2_of_3())], [])
}

test runs_logic_ok() {
  runs_logic(vault, [logic_hash], with_logic(spent(), vault, []))
}

test runs_logic_missing_withdrawal() {
  !runs_logic(vault, [logic_hash], spent())
}

test runs_logic_redeemer_without_withdrawal() {
  // The logic's redeemer alone, its withdrawal dropped.
  let t = with_logic(spent(), vault, [])
  !runs_logic(vault, [logic_hash], Transaction { ..t, withdrawals: [] })
}

test runs_logic_nonzero_withdrawal() {
  let t = with_logic(spent(), vault, [])
  !runs_logic(vault, [logic_hash], Transaction { ..t, withdrawals: [Pair(Script(logic_hash), 1)] })
}

test runs_logic_look_alike() {
  // Another script with the same redeemer shape stands in for the logic.
  let named: Data = LogicRedeemer { vault }
  let t =
    Transaction {
      ..spent(),
      withdrawals: [Pair(Script(other_script), 0)],
      redeemers: [Pair(Withdraw(Script(other_script)), named)],
    }
  !runs_logic(vault, [logic_hash], t)
}

test runs_logic_names_other_vault() {
  !runs_logic(vault, [logic_hash], with_logic(spent(), other_script, []))
}

test runs_logic_malformed_redeemer() {
  let t = with_logic(spent(), vault, [])
  let junk: Data = Void
  !runs_logic(vault, [logic_hash], Transaction { ..t, redeemers: [Pair(Withdraw(Script(logic_hash)), junk)] })
}

test runs_logic_logic_second() {
  // The ledger sorts withdrawals: the logic's need not come first.
  let t = with_logic(spent(), vault, [])
  runs_logic(
    vault,
    [logic_hash],
    Transaction { ..t, withdrawals: [Pair(Script(other_script), 0), Pair(Script(logic_hash), 0)] },
  )
}

test mint_init_with_seed_ok() {
  mint(out_ref(0), guard_hash, InitConfig, vault, with_logic(seeded(), vault, []))
}

test mint_init_needs_seed() {
  !mint(out_ref(5), guard_hash, InitConfig, vault, with_logic(seeded(), vault, []))
}

test mint_manage_needs_no_seed() {
  mint(out_ref(5), guard_hash, ManageAllowances, vault, with_logic(managed(), vault, []))
}

test mint_without_withdrawal() {
  !mint(out_ref(0), guard_hash, InitConfig, vault, seeded())
}

test mint_names_other_vault() {
  !mint(out_ref(0), guard_hash, ManageAllowances, vault, with_logic(managed(), other_script, []))
}

/// An allowance mint, with the config as a reference input.
fn managed() -> Transaction {
  Transaction { ..seeded(), outputs: [], reference_inputs: [config_input(cfg_2_of_3())] }
}
