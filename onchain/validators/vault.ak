use aiken/crypto.{ScriptHash}
use cardano/address.{Script}
use cardano/transaction.{
  Input, OutputReference, Spend, Transaction, Withdraw, find_input,
}
use vault/allowance_fixtures as afx
use vault/config
use vault/fixtures
use vault/forwarder
use vault/types.{
  AgentTrade, InitConfig, LogicRedeemer, ManageAllowances, MintRedeemer,
  OwnerManage,
}

/// A vault: its hash is its address and its token policy. Its rules are the
/// logics its config names, and the guard's (lib/vault/forwarder.ak), so its
/// hash never changes when its owners rotate or switch logics.
/// Parameterised by a seed UTxO and the guard.
validator vault(seed: OutputReference, guard: ScriptHash) {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own) = own_input.output.address.payment_credential
    forwarder.spend(own, guard, tx)
  }

  mint(redeemer: MintRedeemer, policy: ScriptHash, tx: Transaction) {
    forwarder.mint(seed, guard, redeemer, policy, tx)
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Wiring tests through the compiled entry points. The rules are the logic's
// (validators/logic.ak, lib/vault/logic.ak).

fn manage() -> Data {
  let r: Data = OwnerManage
  r
}

/// Owners spend a treasury UTxO of vault `of` (out_ref 1).
fn treasury_tx(of: ByteArray) -> Transaction {
  let input =
    Input {
      output_reference: fixtures.out_ref(1),
      output: fixtures.plain_output(config.canonical_address(of), fixtures.ada(100)),
    }
  fixtures.tx([input], [fixtures.config_input(fixtures.cfg_2_of_3())], [], [fixtures.owner_a, fixtures.owner_b])
}

fn spend(t: Transaction) -> Bool {
  vault.spend(fixtures.out_ref(0), fixtures.guard_hash, None, manage(), fixtures.out_ref(1), t)
}

test wiring_spend_ok() {
  spend(fixtures.with_logic(treasury_tx(fixtures.vault), fixtures.vault, [Pair(Spend(fixtures.out_ref(1)), manage())]))
}

test wiring_spend_fails_for_unknown_own_ref() fail {
  let t = fixtures.with_logic(treasury_tx(fixtures.vault), fixtures.vault, [])
  vault.spend(fixtures.out_ref(0), fixtures.guard_hash, None, manage(), fixtures.out_ref(42), t)
}

test wiring_spend_without_logic() {
  !spend(treasury_tx(fixtures.vault))
}

test wiring_spend_logic_names_other_vault() {
  !spend(fixtures.with_logic(treasury_tx(fixtures.vault), fixtures.other_script, []))
}

test wiring_spend_look_alike_logic() {
  // Another script, same redeemer shape, naming this vault.
  let named: Data = LogicRedeemer { vault: fixtures.vault }
  let t =
    Transaction {
      ..treasury_tx(fixtures.vault),
      withdrawals: [Pair(Script(fixtures.other_script), 0)],
      redeemers: [Pair(Withdraw(Script(fixtures.other_script)), named)],
    }
  !spend(t)
}

test wiring_spend_vault_y_while_logic_runs_for_x() fail {
  // Vault Y's UTxO: Y's own forwarder sees the logic named for X.
  spend(fixtures.with_logic(treasury_tx(fixtures.other_script), fixtures.vault, []))
}

fn seeded() -> Transaction {
  let seed =
    Input {
      output_reference: fixtures.out_ref(0),
      output: fixtures.plain_output(fixtures.wallet(fixtures.owner_a), fixtures.ada(5)),
    }
  fixtures.tx([seed], [], [fixtures.config_output(fixtures.cfg_2_of_3())], [])
    |> fixtures.with_mint(fixtures.config_nft())
}

test wiring_init_config() {
  vault.mint(fixtures.out_ref(0), fixtures.guard_hash, InitConfig, fixtures.vault, fixtures.with_logic(seeded(), fixtures.vault, []))
}

test wiring_init_config_wrong_seed() {
  !vault.mint(fixtures.out_ref(5), fixtures.guard_hash, InitConfig, fixtures.vault, fixtures.with_logic(seeded(), fixtures.vault, []))
}

test wiring_mint_without_logic() {
  let t = Transaction { ..seeded(), outputs: [], reference_inputs: [fixtures.config_input(fixtures.cfg_2_of_3())] }
  !vault.mint(fixtures.out_ref(0), fixtures.guard_hash, ManageAllowances, fixtures.vault, t)
}

test wiring_mint_logic_names_other_vault() {
  !vault.mint(fixtures.out_ref(0), fixtures.guard_hash, InitConfig, fixtures.vault, fixtures.with_logic(seeded(), fixtures.other_script, []))
}

// ---------------------------------------------------------------------------
// Budget: the forwarder alone, on a trade (two withdrawals, three
// redeemers). validators/logic.ak benches the forwarder and the logic
// together at maximum sizes.

test bench_forwarder_spend() {
  let s = afx.trade_scenario()
  let r: Data = AgentTrade { intent_hash: afx.intent }
  let t = fixtures.with_logic(afx.build_trade(s), fixtures.vault, [Pair(Spend(fixtures.out_ref(10)), r)])
  vault.spend(fixtures.out_ref(0), fixtures.guard_hash, None, r, fixtures.out_ref(10), t)
}

test bench_forwarder_mint() {
  vault.mint(fixtures.out_ref(0), fixtures.guard_hash, InitConfig, fixtures.vault, fixtures.with_logic(seeded(), fixtures.vault, []))
}
