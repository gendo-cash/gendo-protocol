//// The shared logic's own rules: which redeemers it judges, and that it
//// refuses any other vault (or other Plutus script) in the tx. The handlers'
//// rules are tested through the logic in their own modules.

use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{Input, Mint, Spend, Transaction}
use vault/allowance.{allowance_name}
use vault/allowance_fixtures.{base_datum, intent}
use vault/config.{canonical_address}
use vault/fixtures.{
  ada, cfg_2_of_3, config_input, logic_hash, other_script, out_ref, output,
  owner_a, owner_b, plain_output, script_address_with_stake, stranger,
  tx, vault, wallet, with_logic, with_mint,
}
use vault/via_logic
use vault/types.{AgentSpend, ManageAllowances, OwnerManage}

fn manage() -> Data {
  let r: Data = OwnerManage
  r
}

/// A treasury UTxO of vault `of`.
fn treasury_of(of: ByteArray, n: Int) -> Input {
  Input { output_reference: out_ref(n), output: plain_output(canonical_address(of), ada(100)) }
}

/// Owners at threshold move `inputs`: every guard but the logic's own passes.
fn owners_move(inputs: List<Input>) -> Transaction {
  tx(inputs, [config_input(cfg_2_of_3())], [plain_output(wallet(stranger), ada(99))], [owner_a, owner_b])
}

test owner_spend_ok() {
  let t = with_logic(owners_move([treasury_of(vault, 1)]), vault, [Pair(Spend(out_ref(1)), manage())])
  via_logic.run(vault, t)
}

test two_vaults_inputs_refused() fail {
  // Vault Y's input rides along, with its own (forwarded) redeemer.
  let t =
    with_logic(
      owners_move([treasury_of(vault, 1), treasury_of(other_script, 2)]),
      vault,
      [Pair(Spend(out_ref(1)), manage()), Pair(Spend(out_ref(2)), manage())],
    )
  via_logic.run(vault, t)
}

test vault_y_input_while_logic_runs_for_x() fail {
  let t = with_logic(owners_move([treasury_of(other_script, 2)]), vault, [Pair(Spend(out_ref(2)), manage())])
  via_logic.run(vault, t)
}

test native_script_input_allowed() {
  // A native-script wallet funds the tx: it has no redeemer, so no rule here.
  let native = Input { output_reference: out_ref(3), output: plain_output(Address { payment_credential: Script(stranger), stake_credential: None }, ada(5)) }
  let t = with_logic(owners_move([treasury_of(vault, 1), native]), vault, [Pair(Spend(out_ref(1)), manage())])
  via_logic.run(vault, t)
}

test stake_addressed_input_judged() {
  // A UTxO at the vault's script with a stake part is the vault's too.
  let off = Input { output_reference: out_ref(4), output: plain_output(script_address_with_stake(stranger), ada(100)) }
  let t =
    with_logic(
      tx([off], [config_input(cfg_2_of_3())], [plain_output(wallet(stranger), ada(99))], [stranger]),
      vault,
      [Pair(Spend(out_ref(4)), manage())],
    )
  !via_logic.run(vault, t)
}

test malformed_spend_redeemer_refused() fail {
  let junk: Data = 42
  let t = with_logic(owners_move([treasury_of(vault, 1)]), vault, [Pair(Spend(out_ref(1)), junk)])
  via_logic.run(vault, t)
}

test every_vault_input_judged() fail {
  // The treasury passes OwnerManage; the second input's AgentSpend can't
  // pass beside it, and one failing input fails the tx.
  let agent: Data = AgentSpend { intent_hash: intent }
  let t =
    with_logic(
      owners_move([treasury_of(vault, 1), treasury_of(vault, 2)]),
      vault,
      [Pair(Spend(out_ref(1)), manage()), Pair(Spend(out_ref(2)), agent)],
    )
  via_logic.run(vault, t)
}

test no_vault_redeemers_passes() {
  // Nothing of the vault's moves, so there's nothing to judge.
  let t = with_logic(tx([Input { output_reference: out_ref(5), output: plain_output(wallet(owner_a), ada(5)) }], [], [], []), vault, [])
  via_logic.run(vault, t)
}

// ---------------------------------------------------------------------------
// Mints

fn manage_allowances() -> Data {
  let r: Data = ManageAllowances
  r
}

fn funding() -> Input {
  Input { output_reference: out_ref(30), output: plain_output(wallet(owner_a), ada(200)) }
}

fn allowance_out() -> transaction.Output {
  output(
    canonical_address(vault),
    assets.merge(ada(50), assets.from_asset(vault, allowance_name(out_ref(30)), 1)),
    base_datum(),
  )
}

fn create(signers: List<ByteArray>, extra: assets.Assets) -> Transaction {
  tx([funding()], [config_input(cfg_2_of_3())], [allowance_out()], signers)
    |> with_mint(assets.merge(assets.from_asset(vault, allowance_name(out_ref(30)), 1), extra))
}

test mint_ok() {
  via_logic.run(vault, with_logic(create([owner_a, owner_b], assets.zero), vault, [Pair(Mint(vault), manage_allowances())]))
}

test mint_runs_mint_rules() fail {
  via_logic.run(vault, with_logic(create([owner_a], assets.zero), vault, [Pair(Mint(vault), manage_allowances())]))
}

test foreign_mint_refused() fail {
  // Another Plutus policy mints in the same tx (another vault's, say).
  let t =
    with_logic(
      create([owner_a, owner_b], assets.from_asset(other_script, "x", 1)),
      vault,
      [Pair(Mint(vault), manage_allowances()), Pair(Mint(other_script), manage_allowances())],
    )
  via_logic.run(vault, t)
}
