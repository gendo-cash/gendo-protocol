use aiken/collection/list
use apps/minswap/fixtures as mfx
use apps/minswap/place as minswap_place
use apps/minswap/types.{MinswapSettings, OnlyPools as MinswapOnly} as mtypes
use apps/sundae/fixtures as sfx
use apps/sundae/place as sundae_place
use apps/sundae/types.{
  OnlyPools as SundaeOnly, OrderDatum as SundaeOrder, SundaeSettings,
} as stypes
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets
use cardano/certificate.{
  AlwaysAbstain, AlwaysNoConfidence, Certificate, DelegateBlockProduction,
  DelegateBoth, DelegateCredential, DelegateVote, RegisterAndDelegateCredential,
  RegisterCredential, Registered, UnregisterCredential,
}
use cardano/transaction.{
  Input, Mint, Output, OutputReference, Spend, Transaction, placeholder,
}
use vault/allowance
use vault/allowance_fixtures as afx
use vault/config
use vault/fixtures
use vault/forwarder
use vault/logic as rules
use vault/registration.{publish_ok}
use vault/types.{
  Absorb, AgentSpend, AgentTrade, AllowanceDatum, AppConfig, AssetCap, Cancel,
  CoSignedSpend, ConfigDatum, InitConfig, LogicRedeemer, ManageAllowances,
  MintRedeemer, OwnerManage, PotDatum, Release, SpendRedeemer, max_assets,
  max_destinations, max_owners,
}

/// The shared logic, split by path (lib/vault/logic.ak), one of each per
/// network, unparameterised. A vault's config names them; its forwarder runs
/// one as a withdraw-zero naming that vault. Payments:
validator pay {
  withdraw(redeemer: LogicRedeemer, account: Credential, tx: Transaction) {
    expect Script(own) = account
    rules.run_pay(redeemer.vault, own, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    publish_ok(certificate)
  }

  else(_) {
    fail
  }
}

/// Trades and pots.
validator trade {
  withdraw(redeemer: LogicRedeemer, account: Credential, tx: Transaction) {
    expect Script(own) = account
    rules.run_trade(redeemer.vault, own, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    publish_ok(certificate)
  }

  else(_) {
    fail
  }
}

/// Owners' paths and the vault's mints.
validator owner {
  withdraw(redeemer: LogicRedeemer, account: Credential, tx: Transaction) {
    expect Script(_) = account
    rules.run_owner(redeemer.vault, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    publish_ok(certificate)
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Wiring tests through the compiled entry point, with the forwarder's rule
// over the same tx. The rules themselves are tested in lib/.

/// The vault's share of `t` from whichever of its logics accepts it: each
/// refuses the others' paths, so at most one does.
fn withdraw(t: Transaction) -> Bool {
  let r = LogicRedeemer { vault: fixtures.vault }
  let acct = Script(fixtures.logic_hash)
  or {
    owner.withdraw(r, acct, t),
    pay.withdraw(r, acct, t),
    trade.withdraw(r, acct, t),
  }
}

/// The vault's whole share of a tx spending `ref` under `redeemer`: the
/// forwarder's rule and the logic.
fn spends(t: Transaction, ref: OutputReference, redeemer: SpendRedeemer) -> Bool {
  let r: Data = redeemer
  let t = fixtures.with_logic(t, fixtures.vault, [Pair(Spend(ref), r)])
  forwarder.runs_logic(fixtures.vault, [fixtures.logic_hash], t) && withdraw(t)
}

/// The same for a mint under the vault's policy, seeded by out_ref 0.
fn mints(t: Transaction, redeemer: MintRedeemer) -> Bool {
  let r: Data = redeemer
  let t = fixtures.with_logic(t, fixtures.vault, [Pair(Mint(fixtures.vault), r)])
  forwarder.mint(fixtures.out_ref(0), fixtures.guard_hash, redeemer, fixtures.vault, t) && withdraw(t)
}

test wiring_owner_manage_treasury() {
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.owner_a, fixtures.owner_b],
    )
  spends(t, fixtures.out_ref(1), OwnerManage)
}

test wiring_spend_fails_for_unknown_own_ref() fail {
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.owner_a, fixtures.owner_b],
    )
  spends(t, fixtures.out_ref(42), OwnerManage)
}

test wiring_owner_manage_below_threshold() {
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.owner_a],
    )
  !spends(t, fixtures.out_ref(1), OwnerManage)
}

test wiring_agent_spend_rejects_treasury_utxo() fail {
  // A treasury UTxO (no allowance token) cannot be spent on the agent path.
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.agent_key],
    )
  spends(t, fixtures.out_ref(1), AgentSpend { intent_hash: afx.intent })
}

test wiring_cosigned_rejects_treasury_utxo() fail {
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.agent_key, fixtures.owner_a, fixtures.owner_b],
    )
  spends(t, fixtures.out_ref(1), CoSignedSpend { intent_hash: afx.intent })
}

test wiring_manage_allowances_below_threshold() fail {
  let t =
    fixtures.tx([], [fixtures.config_input(fixtures.cfg_2_of_3())], [], [fixtures.owner_a])
      |> fixtures.with_mint(assets.from_asset(fixtures.vault, afx.token(), -1))
  mints(t, ManageAllowances)
}

test wiring_init_config() {
  let seed =
    Input {
      output_reference: fixtures.out_ref(0),
      output: fixtures.plain_output(fixtures.wallet(fixtures.owner_a), fixtures.ada(5)),
    }
  let t =
    fixtures.tx([seed], [], [fixtures.config_output(fixtures.cfg_2_of_3())], [])
      |> fixtures.with_mint(fixtures.config_nft())
  mints(t, InitConfig)
}

test wiring_init_config_wrong_seed() fail {
  let seed =
    Input {
      output_reference: fixtures.out_ref(5),
      output: fixtures.plain_output(fixtures.wallet(fixtures.owner_a), fixtures.ada(5)),
    }
  let t =
    fixtures.tx([seed], [], [fixtures.config_output(fixtures.cfg_2_of_3())], [])
      |> fixtures.with_mint(fixtures.config_nft())
  mints(t, InitConfig)
}

test wiring_withdraw_key_credential() fail {
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.owner_a, fixtures.owner_b],
    )
  let r: Data = OwnerManage
  owner.withdraw(
    LogicRedeemer { vault: fixtures.vault },
    VerificationKey(fixtures.logic_hash),
    fixtures.with_logic(t, fixtures.vault, [Pair(Spend(fixtures.out_ref(1)), r)]),
  )
}

fn agent_tx() -> Transaction {
  let r: Data = AgentSpend { intent_hash: afx.intent }
  fixtures.with_logic(afx.build(afx.default()), fixtures.vault, [Pair(Spend(fixtures.out_ref(10)), r)])
}

test wiring_agent_spend() {
  withdraw(agent_tx())
}

test wiring_logic_hash_from_account() fail {
  // The logic learns its own hash from its account: run under another
  // hash, the agent's withdrawal rule no longer sees its own withdrawal.
  pay.withdraw(LogicRedeemer { vault: fixtures.vault }, Script(fixtures.other_script), agent_tx())
}

test wiring_pay_runs_for_the_vault_named() fail {
  // Run for another vault, this vault's input is foreign to the payment logic.
  pay.withdraw(LogicRedeemer { vault: fixtures.other_script }, Script(fixtures.logic_hash), agent_tx())
}

test wiring_logic_runs_for_the_vault_named() fail {
  // The logic judges the vault its redeemer names: run for another vault,
  // this vault's input is foreign to it, even with the owners' threshold.
  let t =
    fixtures.tx(
      [fixtures.treasury_input(1, 100)],
      [fixtures.config_input(fixtures.cfg_2_of_3())],
      [],
      [fixtures.owner_a, fixtures.owner_b],
    )
  let r: Data = OwnerManage
  owner.withdraw(
    LogicRedeemer { vault: fixtures.other_script },
    Script(fixtures.logic_hash),
    fixtures.with_logic(t, fixtures.other_script, [Pair(Spend(fixtures.out_ref(1)), r)]),
  )
}

test sweep_reward_balance() {
  // A withdrawal must take the whole reward balance, and anyone can put one
  // in the logic's account (a retired pool's deposit, a proposal's refund):
  // then every vault's zero withdrawal fails until someone takes it out.
  // This tx does: it names a vault and spends nothing of it, so the logic
  // passes, and the sweeper keeps what it withdraws.
  let funding =
    Input {
      output_reference: fixtures.out_ref(7),
      output: fixtures.plain_output(fixtures.wallet(fixtures.stranger), fixtures.ada(5)),
    }
  let t = fixtures.with_logic(fixtures.tx([funding], [], [fixtures.plain_output(fixtures.wallet(fixtures.stranger), fixtures.ada(504))], [fixtures.stranger]), fixtures.vault, [])
  withdraw(Transaction { ..t, withdrawals: [Pair(Script(fixtures.logic_hash), 500_000_000)] })
}

test publish_register_ok() {
  owner.publish(Void, RegisterCredential { credential: Script(fixtures.logic_hash), deposit: Never }, placeholder)
}

test publish_unregister_refused() {
  !owner.publish(Void, UnregisterCredential { credential: Script(fixtures.logic_hash), refund: Never }, placeholder)
}

test publish_delegate_vote_abstain_ok() {
  owner.publish(Void, DelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateVote(AlwaysAbstain) }, placeholder)
}

test publish_register_and_abstain_ok() {
  owner.publish(Void, RegisterAndDelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateVote(AlwaysAbstain), deposit: 2_000_000 }, placeholder)
}

test publish_delegate_elsewhere_refused() {
  // Only "always abstain": never a pool, a DRep or no-confidence, so nobody
  // can make the credential's rewards or votes count for anyone.
  and {
    !owner.publish(Void, DelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateVote(AlwaysNoConfidence) }, placeholder),
    !owner.publish(Void, DelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateVote(Registered(Script(fixtures.logic_hash))) }, placeholder),
    !owner.publish(Void, DelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateBlockProduction { stake_pool: #"00" } }, placeholder),
    !owner.publish(Void, DelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateBoth { stake_pool: #"00", delegate_representative: AlwaysAbstain } }, placeholder),
    !owner.publish(Void, RegisterAndDelegateCredential { credential: Script(fixtures.logic_hash), delegate: DelegateBlockProduction { stake_pool: #"00" }, deposit: 2_000_000 }, placeholder),
  }
}

// ---------------------------------------------------------------------------
// Budget benchmarks at maximum datum sizes (edge D3). The measured units
// include building the test tx, so they over-estimate the on-chain cost.
// Each runs the forwarder's rule and the logic over the same tx: the vault's
// whole share of it. scripts/budget.sh asserts each stays under 50% of the
// per-tx limit.

fn max_config() -> ConfigDatum {
  ConfigDatum {
    ..fixtures.cfg_2_of_3(),
    owners: list.indexed_map(list.repeat(0, max_owners), fn(i, _) { fixtures.key(i) }),
    threshold: max_owners,
  }
}

fn max_scenario() -> afx.Scenario {
  let policies = list.indexed_map(list.repeat(0, max_assets - 1), fn(i, _) { fixtures.key(100 + i) })
  let caps =
    [
      afx.lovelace_cap(1_000_000_000, 1_000_000_000),
      ..list.map(policies, fn(p) { AssetCap { policy: p, name: "T", window_cap: 1_000_000, tx_cap: 1_000_000 } })
    ]
  let dests =
    list.indexed_map(
      list.repeat(0, max_destinations),
      fn(i, _) { fixtures.wallet_with_stake(fixtures.key(200 + i), fixtures.key(230 + i)) },
    )
  let tokens = list.foldl(policies, assets.zero, fn(p, acc) { assets.merge(acc, assets.from_asset(p, "T", 1000)) })
  let per_payment =
    list.foldl(policies, fixtures.ada(2), fn(p, acc) { assets.merge(acc, assets.from_asset(p, "T", 1)) })
  let d =
    AllowanceDatum {
      ..afx.base_datum(),
      destinations: dests,
      caps: caps,
      spent: list.repeat(0, max_assets),
    }
  // Every payment goes to the *last* destination: worst case for list.has.
  let last = list.foldl(dests, fixtures.wallet(fixtures.stranger), fn(a, _) { a })
  afx.Scenario {
    ..afx.scenario(d),
    cfg: max_config(),
    in_value: fixtures.ada(500)
      |> assets.merge(tokens)
      |> assets.merge(assets.from_asset(fixtures.vault, afx.token(), 1)),
    payments: list.repeat(afx.pay(last, per_payment), max_destinations),
  }
}

test bench_agent_spend_max_sizes() {
  let s = max_scenario()
  spends(afx.build(s), fixtures.out_ref(10), AgentSpend { intent_hash: afx.intent })
}

test bench_cosigned_spend_max_sizes() {
  let s = afx.Scenario { ..max_scenario(), signers: [fixtures.agent_key, ..max_config().owners] }
  spends(afx.build(s), fixtures.out_ref(10), CoSignedSpend { intent_hash: afx.intent })
}

test bench_owner_reclaim_max_config() {
  let s = afx.Scenario { ..max_scenario(), signers: max_config().owners }
  spends(afx.build(s), fixtures.out_ref(10), OwnerManage)
}

/// The largest trade through `app`: the most owners, payees, caps and apps
/// (the traded app listed last: worst case for list.find and list.has),
/// `orders` and payments to the last payee filling the rest of the outputs.
fn max_trade_scenario(app: AppConfig, orders: List<Output>) -> afx.Scenario {
  let s = max_scenario()
  expect Some(base) = s.typed
  let other =
    fn(n: ByteArray, i: Int) {
      AppConfig {
        name: n,
        adapter: fixtures.key(140 + i),
        order_script: fixtures.key(150 + i),
        settings: Void,
      }
    }
  let apps = [other("a", 0), other("b", 1), other("c", 2), app]
  let d = AllowanceDatum { ..base, apps: ["a", "b", "c", app.name] }
  afx.Scenario {
    ..s,
    input_datum: d,
    typed: Some(d),
    cfg: ConfigDatum { ..max_config(), apps: apps },
    payments: list.concat(orders, list.take(s.payments, max_destinations - list.length(orders))),
  }
}

test bench_agent_trade_max_sizes() {
  let orders = list.repeat(fixtures.plain_output(afx.order_address(), fixtures.ada(7)), 3)
  let s = max_trade_scenario(afx.minswap_app(), orders)
  spends(afx.build_trade(s), fixtures.out_ref(10), AgentTrade { intent_hash: afx.intent })
}

// A whole trade tx at maximum sizes, built once: the forwarder, the logic
// and the app's adapter all run on it. Three orders; the app's settings list
// eight pools with the traded one last. Building this tx costs more than a
// third of what these tests measure, so scripts/budget.sh takes the
// build_trade_* tests out of the whole_trade_* ones: what's left runs on chain.

/// The trade tx through `adapter`, with `pools` as reference inputs.
fn trade_tx(s: afx.Scenario, adapter: ByteArray, pools: List<Input>) -> Transaction {
  let r: Data = AgentTrade { intent_hash: afx.intent }
  let t =
    Transaction {
      ..afx.build(s),
      reference_inputs: [fixtures.config_input(s.cfg), ..pools],
      withdrawals: [Pair(Script(adapter), 0)],
    }
  fixtures.with_logic(t, fixtures.vault, [Pair(Spend(fixtures.out_ref(10)), r)])
}

fn minswap_trade() -> Transaction {
  let settings: Data =
    MinswapSettings {
      ..mfx.settings(),
      pools: MinswapOnly([#"01", #"02", #"03", #"04", #"05", #"06", #"07", mfx.lp_name]),
    }
  let o = mfx.order(mfx.order_datum())
  let s = max_trade_scenario(mfx.app(settings), [o, o, o])
  trade_tx(s, mfx.adapter, [mfx.pool_input(mfx.lp_name, mfx.pool_datum())])
}

fn minswap_reinvest_trade() -> Transaction {
  let settings: Data =
    MinswapSettings {
      ..mfx.settings(),
      pools: MinswapOnly([#"01", #"02", #"03", #"04", #"05", #"06", #"07", mfx.lp_name]),
    }
  let o = mfx.order(mfx.reinvest_order(mfx.order_datum()))
  let s = max_trade_scenario(mfx.app(settings), [o, o, o])
  expect Some(base) = s.typed
  let reinvest = AllowanceDatum { ..base, reinvest: True }
  let s = afx.Scenario { ..s, input_datum: reinvest, typed: Some(reinvest) }
  trade_tx(s, mfx.adapter, [mfx.pool_input(mfx.lp_name, mfx.pool_datum())])
}

fn sundae_trade() -> Transaction {
  let settings: Data =
    SundaeSettings {
      ..sfx.settings(),
      pools: SundaeOnly([#"01", #"02", #"03", #"04", #"05", #"06", #"07", sfx.ident]),
    }
  let owner = sundae_place.expected_owner(sfx.adapter, max_config().owners, max_config().threshold)
  let o = sfx.order(SundaeOrder { ..sfx.order_datum(), owner: owner })
  let s = max_trade_scenario(sfx.app(settings), [o, o, o])
  trade_tx(s, sfx.adapter, [sfx.pool_input(sfx.ident, sfx.pool_datum())])
}

test whole_trade_minswap() {
  let t = minswap_trade()
  and {
    forwarder.runs_logic(fixtures.vault, [fixtures.logic_hash], t),
    withdraw(t),
    minswap_place.place(mfx.adapter, mfx.dep(), t),
  }
}

test whole_trade_sundae() {
  let t = sundae_trade()
  and {
    forwarder.runs_logic(fixtures.vault, [fixtures.logic_hash], t),
    withdraw(t),
    sundae_place.place(sfx.adapter, sfx.dep(), t),
  }
}

test whole_trade_minswap_reinvest() {
  let t = minswap_reinvest_trade()
  and {
    forwarder.runs_logic(fixtures.vault, [fixtures.logic_hash], t),
    withdraw(t),
    minswap_place.place(mfx.adapter, mfx.dep(), t),
  }
}

test build_trade_minswap_reinvest() {
  minswap_reinvest_trade().fee > 0
}

/// Building the tx alone (and reading one field).
test build_trade_minswap() {
  minswap_trade().fee > 0
}

test build_trade_sundae() {
  sundae_trade().fee > 0
}

// v3: held payments through the entry point.

fn held_spend_tx(outputs, signers, lower) -> (Input, Transaction) {
  let input =
    Input {
      output_reference: fixtures.out_ref(50),
      output: afx.held(afx.untrusted(), fixtures.ada(5), afx.release_ok()),
    }
  (
    input,
    Transaction {
      ..fixtures.tx([input], [fixtures.config_input(fixtures.cfg_2_of_3())], outputs, signers),
      fee: afx.held_release_fee,
      validity_range: afx.closed(lower, lower + 600_000),
    },
  )
}

test wiring_release() {
  let (input, t) =
    held_spend_tx([fixtures.plain_output(afx.untrusted(), assets.from_lovelace(5_000_000 - afx.held_release_fee))], [], afx.release_ok())
  spends(t, input.output_reference, Release)
}

test wiring_cancel() {
  let (input, t) =
    held_spend_tx(
      [fixtures.plain_output(config.canonical_address(fixtures.vault), fixtures.ada(5))],
      [fixtures.owner_c],
      afx.release_ok() - 60_000,
    )
  spends(t, input.output_reference, Cancel)
}

// v3 benches: held payments and one-click creation at max sizes.

/// The largest payee: a key address with a stake part.
fn big_payee() {
  fixtures.wallet_with_stake(fixtures.stranger, fixtures.owner_a)
}

test bench_agent_spend_held_max_sizes() {
  let s = max_scenario()
  let release_after = s.upper + max_config().hold_ms
  let per_payment = fixtures.ada(1)
  let held = list.repeat(afx.held(big_payee(), per_payment, release_after), max_destinations)
  let s = afx.Scenario { ..s, payments: held }
  spends(afx.build(s), fixtures.out_ref(10), AgentSpend { intent_hash: afx.intent })
}

fn max_held_spend(outputs, signers) -> Transaction {
  let input =
    Input {
      output_reference: fixtures.out_ref(50),
      output: afx.held(big_payee(), fixtures.ada(5), afx.release_ok()),
    }
  Transaction {
    ..fixtures.tx([input], [fixtures.config_input(max_config())], outputs, signers),
    fee: afx.held_release_fee,
    validity_range: afx.closed(afx.release_ok(), afx.release_ok() + 600_000),
  }
}

test bench_release() {
  let t = max_held_spend([fixtures.plain_output(big_payee(), assets.from_lovelace(5_000_000 - afx.held_release_fee))], [])
  spends(t, fixtures.out_ref(50), Release)
}

test bench_cancel() {
  // The last owner signs: worst case for the owner lookup.
  let last = list.foldl(max_config().owners, fixtures.owner_a, fn(k, _) { k })
  let t =
    max_held_spend(
      [fixtures.plain_output(config.canonical_address(fixtures.vault), fixtures.ada(5))],
      [last],
    )
  spends(t, fixtures.out_ref(50), Cancel)
}

test bench_init_with_allowance() {
  let seed =
    Input {
      output_reference: fixtures.out_ref(0),
      output: fixtures.plain_output(fixtures.wallet(fixtures.owner_a), fixtures.ada(100)),
    }
  let name = allowance.allowance_name(fixtures.out_ref(0))
  let allowance_out =
    fixtures.output(
      config.canonical_address(fixtures.vault),
      assets.merge(fixtures.ada(50), assets.from_asset(fixtures.vault, name, 1)),
      afx.base_datum(),
    )
  let config_out =
    fixtures.output(
      config.canonical_address(fixtures.vault),
      assets.merge(fixtures.ada(2), fixtures.config_nft()),
      max_config(),
    )
  let t =
    fixtures.tx([seed], [], [config_out, allowance_out], max_config().owners)
      |> fixtures.with_mint(assets.merge(fixtures.config_nft(), assets.from_asset(fixtures.vault, name, 1)))
  mints(t, InitConfig)
}

// Pots: the most pots one Absorb carries (the SDK's MAX_POTS_PER_ABSORB), each
// holding the largest value a pot can (every capped asset), next to the
// largest allowance. Runs the forwarder on every input and the logic once.

const absorb_pots: Int = 5

fn absorb_tx() -> (Input, Transaction) {
  let s = max_scenario()
  expect Some(base) = s.typed
  let d = AllowanceDatum { ..base, reinvest: True }
  let name = afx.token()
  let allowance =
    Input {
      output_reference: fixtures.out_ref(10),
      output: fixtures.output(config.canonical_address(fixtures.vault), s.in_value, d),
    }
  let pot_value =
    list.foldl(
      list.drop(d.caps, 1),
      fixtures.ada(2),
      fn(c, acc) { assets.merge(acc, assets.from_asset(c.policy, c.name, 5)) },
    )
  let pots =
    list.indexed_map(
      list.repeat(0, absorb_pots),
      fn(i, _) {
        Input {
          output_reference: fixtures.out_ref(100 + i),
          output: fixtures.output(config.canonical_address(fixtures.vault), pot_value, PotDatum { allowance: name }),
        }
      },
    )
  let total =
    list.foldl(pots, allowance.output.value, fn(p, acc) { assets.merge(acc, p.output.value) })
  let continuing = Output { ..allowance.output, value: total }
  let fee_in =
    Input {
      output_reference: fixtures.out_ref(30),
      output: fixtures.plain_output(fixtures.wallet(fixtures.agent_key), fixtures.ada(5)),
    }
  let change = fixtures.plain_output(fixtures.wallet(fixtures.agent_key), assets.from_lovelace(4_000_000))
  let r: Data = Absorb
  let t =
    fixtures.with_logic(
      Transaction {
        ..placeholder,
        inputs: [allowance, fee_in, ..pots],
        reference_inputs: [fixtures.config_input(max_config())],
        outputs: [continuing, change],
        fee: 1_000_000,
      },
      fixtures.vault,
      list.map([allowance, ..pots], fn(i) { Pair(Spend(i.output_reference), r) }),
    )
  (allowance, t)
}

test bench_absorb_max_pots() {
  let (_, t) = absorb_tx()
  // Each of the 1 + N vault inputs runs the forwarder; the logic runs once.
  let runs_forwarder = list.all(list.repeat(0, 1 + absorb_pots), fn(_) { forwarder.runs_logic(fixtures.vault, [fixtures.logic_hash], t) })
  runs_forwarder && withdraw(t)
}
