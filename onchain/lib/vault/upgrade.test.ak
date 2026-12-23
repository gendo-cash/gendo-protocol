//// Switching logics: which scripts a vault's forwarder accepts, and the
//// guard's paths (the owners' override, the wait before a switch, cancelling
//// and activating one).

use aiken/builtin
use aiken/collection/list
use aiken/interval.{Interval, IntervalBound, NegativeInfinity, PositiveInfinity}
use cardano/address.{Script}
use cardano/assets
use cardano/transaction.{Input, Mint, Output, Spend, Transaction, Withdraw}
use vault/config.{canonical_address}
use vault/fixtures.{
  ada, agent_key, cfg_2_of_3, config_nft, config_output, guard_hash,
  logic_hash, other_script, out_ref, owner_a, owner_b, owner_c, range,
  stranger, treasury_input, tx, upgrade_delay, vault, wallet,
}
use vault/forwarder
use vault/guard
use vault/owner
use vault/owners.{is_valid_config}
use vault/types.{
  ActivateUpgrade, AgentSpend, CancelUpgrade, ConfigDatum, InitConfig,
  LogicRedeemer, ManageAllowances, OwnerManage, OwnerOverride, Pending,
}

const new_logic: ByteArray =
  #"2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d"

const after: Int = 1_000_000_000

fn pending_cfg() -> ConfigDatum {
  ConfigDatum { ..cfg_2_of_3(), pending: Some(Pending { logics: [new_logic], after }) }
}

fn switched_cfg() -> ConfigDatum {
  ConfigDatum { ..cfg_2_of_3(), logics: [new_logic] }
}

fn config_in(cfg: ConfigDatum) -> Input {
  Input { output_reference: out_ref(900), output: config_output(cfg) }
}

/// A withdraw-zero from `script` naming the vault.
fn running(t: Transaction, script: ByteArray) -> Transaction {
  let named: Data = LogicRedeemer { vault }
  Transaction {
    ..t,
    withdrawals: [Pair(Script(script), 0)],
    redeemers: [Pair(Withdraw(Script(script)), named), ..t.redeemers],
  }
}

// The forwarder: a named logic, or the guard ------------------------------

fn pays(cfg: ConfigDatum, script: ByteArray) -> Transaction {
  running(tx([treasury_input(1, 10)], [config_in(cfg)], [], [agent_key]), script)
}

fn forwards(t: Transaction) -> Bool {
  forwarder.spend(vault, guard_hash, t)
}

test runs_a_logic_the_config_names() {
  forwards(pays(cfg_2_of_3(), logic_hash))
}

test runs_the_guard() {
  forwards(pays(cfg_2_of_3(), guard_hash))
}

test refuses_a_logic_the_config_doesnt_name() {
  !forwards(pays(cfg_2_of_3(), other_script))
}

test a_waiting_switch_doesnt_apply_until_activated() {
  !forwards(pays(pending_cfg(), new_logic))
}

test any_of_several_named_logics() {
  let cfg = ConfigDatum { ..cfg_2_of_3(), logics: [other_script, logic_hash] }
  forwards(pays(cfg, logic_hash)) && forwards(pays(cfg, other_script))
}

test refuses_a_logic_named_for_another_vault() {
  let named: Data = LogicRedeemer { vault: other_script }
  let t = pays(cfg_2_of_3(), logic_hash)
  !forwards(Transaction { ..t, redeemers: [Pair(Withdraw(Script(logic_hash)), named)] })
}

test refuses_a_nonzero_withdrawal() {
  let t = pays(cfg_2_of_3(), logic_hash)
  !forwards(Transaction { ..t, withdrawals: [Pair(Script(logic_hash), 1)] })
}

test refuses_without_a_config() fail {
  forwards(Transaction { ..pays(cfg_2_of_3(), logic_hash), reference_inputs: [] })
}

test refuses_a_config_off_its_address() fail {
  let moved = Output { ..config_output(cfg_2_of_3()), address: wallet(stranger) }
  forwards(Transaction { ..pays(cfg_2_of_3(), logic_hash), reference_inputs: [Input { output_reference: out_ref(900), output: moved }] })
}

test extra_config_fields_dont_break_the_forwarder() {
  // Later logics may add fields after the frozen prefix.
  let d: Data = cfg_2_of_3()
  let wider = builtin.constr_data(0, list.concat(builtin.snd_pair(builtin.un_constr_data(d)), [builtin.i_data(7)]))
  let o = fixtures.output(canonical_address(vault), assets.merge(ada(2), config_nft()), wider)
  forwards(Transaction { ..pays(cfg_2_of_3(), logic_hash), reference_inputs: [Input { output_reference: out_ref(900), output: o }] })
}

fn seed() -> Input {
  Input { output_reference: out_ref(0), output: fixtures.plain_output(wallet(owner_a), ada(5)) }
}

test a_new_vault_runs_the_logic_its_config_names() {
  let t = fn(script) { running(tx([seed()], [], [config_output(switched_cfg())], []), script) }
  and {
    forwarder.mint(out_ref(0), guard_hash, InitConfig, vault, t(new_logic)),
    !forwarder.mint(out_ref(0), guard_hash, InitConfig, vault, t(logic_hash)),
  }
}

test allowance_mints_run_a_named_logic() {
  let t = fn(script) { running(tx([], [config_in(cfg_2_of_3())], [], []), script) }
  forwarder.mint(out_ref(0), guard_hash, ManageAllowances, vault, t(logic_hash)) && !forwarder.mint(out_ref(0), guard_hash, ManageAllowances, vault, t(other_script))
}

// The guard -----------------------------------------------------------------

/// `redeemer` on each of `inputs` (the vault's), judged by the guard.
fn guarded(t: Transaction, inputs: List<Input>, redeemer: Data) -> Bool {
  let rs = list.map(inputs, fn(i) { Pair(Spend(i.output_reference), redeemer) })
  guard.run(vault, upgrade_delay, Transaction { ..t, redeemers: rs })
}

fn override() -> Data {
  let r: Data = OwnerOverride
  r
}

fn cancel() -> Data {
  let r: Data = CancelUpgrade
  r
}

fn activate() -> Data {
  let r: Data = ActivateUpgrade
  r
}

fn owners_take(signers: List<ByteArray>) -> Bool {
  let t = tx([treasury_input(1, 10)], [config_in(cfg_2_of_3())], [], signers)
  guarded(t, [treasury_input(1, 10)], override())
}

test override_moves_funds_with_the_threshold() {
  owners_take([owner_a, owner_b])
}

test override_below_threshold() {
  !owners_take([owner_a])
}

test override_never_by_the_agent() {
  !owners_take([agent_key, stranger, owner_c])
}

test override_counts_each_owner_once() {
  !owners_take([owner_a, owner_a])
}

/// The owners spend the config and write `next` back, valid for [0, upper).
fn rewrite(before: ConfigDatum, next: Output, upper: Int, signers: List<ByteArray>) -> Transaction {
  Transaction { ..tx([config_in(before)], [], [next], signers), validity_range: range(0, upper) }
}

fn overrides(before: ConfigDatum, next: Output, upper: Int) -> Bool {
  guarded(rewrite(before, next, upper, [owner_a, owner_b]), [config_in(before)], override())
}

fn proposing(by: Int) -> Output {
  config_output(ConfigDatum { ..cfg_2_of_3(), pending: Some(Pending { logics: [new_logic], after: by }) })
}

test override_proposes_a_switch_after_the_wait() {
  overrides(cfg_2_of_3(), proposing(100 + upgrade_delay), 100)
}

test override_cant_shorten_the_wait() {
  !overrides(cfg_2_of_3(), proposing(100 + upgrade_delay - 1), 100)
}

test override_cant_propose_without_an_upper_bound() fail {
  let t = rewrite(cfg_2_of_3(), proposing(100 + upgrade_delay), 100, [owner_a, owner_b])
  let open =
    Interval {
      lower_bound: IntervalBound { bound_type: NegativeInfinity, is_inclusive: True },
      upper_bound: IntervalBound { bound_type: PositiveInfinity, is_inclusive: True },
    }
  guarded(Transaction { ..t, validity_range: open }, [config_in(cfg_2_of_3())], override())
}

test override_cant_switch_at_once() {
  !overrides(cfg_2_of_3(), config_output(switched_cfg()), 100)
}

test override_cant_propose_no_logic() {
  let next = ConfigDatum { ..cfg_2_of_3(), pending: Some(Pending { logics: [], after: 100 + upgrade_delay }) }
  !overrides(cfg_2_of_3(), config_output(next), 100)
}

test override_keeps_or_clears_a_waiting_switch() {
  overrides(pending_cfg(), config_output(pending_cfg()), after) && overrides(pending_cfg(), config_output(cfg_2_of_3()), after)
}

test override_changes_the_rest_of_the_config() {
  // Owners' break-glass: anything but the logics and the wait.
  overrides(cfg_2_of_3(), config_output(ConfigDatum { ..cfg_2_of_3(), owners: [owner_c], threshold: 1 }), 100)
}

test override_keeps_the_config_at_home() {
  !overrides(cfg_2_of_3(), Output { ..config_output(cfg_2_of_3()), address: wallet(owner_a) }, 100)
}

test override_no_reference_script_on_the_config() {
  !overrides(cfg_2_of_3(), Output { ..config_output(cfg_2_of_3()), reference_script: Some(logic_hash) }, 100)
}

test override_config_must_come_back() fail {
  let t = rewrite(cfg_2_of_3(), config_output(cfg_2_of_3()), 100, [owner_a, owner_b])
  guarded(Transaction { ..t, outputs: [] }, [config_in(cfg_2_of_3())], override())
}

fn cancels(signers: List<ByteArray>, next: ConfigDatum, upper: Int) -> Bool {
  guarded(rewrite(pending_cfg(), config_output(next), upper, signers), [config_in(pending_cfg())], cancel())
}

test any_one_owner_cancels_before_the_switch() {
  cancels([owner_a], cfg_2_of_3(), after) && cancels([owner_c], cfg_2_of_3(), after)
}

test cancel_never_by_a_stranger() {
  !cancels([stranger, agent_key], cfg_2_of_3(), after)
}

test cancel_too_late() {
  !cancels([owner_a], cfg_2_of_3(), after + 1)
}

test cancel_changes_nothing_else() {
  and {
    !cancels([owner_a], ConfigDatum { ..cfg_2_of_3(), paused: True }, after),
    !cancels([owner_a], ConfigDatum { ..cfg_2_of_3(), owners: [owner_a], threshold: 1 }, after),
    !cancels([owner_a], pending_cfg(), after),
  }
}

test cancel_keeps_the_value() {
  let o = Output { ..config_output(cfg_2_of_3()), value: assets.merge(ada(1), config_nft()) }
  !guarded(rewrite(pending_cfg(), o, after, [owner_a]), [config_in(pending_cfg())], cancel())
}

test cancel_without_a_switch() fail {
  guarded(rewrite(cfg_2_of_3(), config_output(cfg_2_of_3()), after, [owner_a]), [config_in(cfg_2_of_3())], cancel())
}

test cancel_only_on_the_config() {
  let t = Transaction { ..tx([treasury_input(1, 10)], [config_in(pending_cfg())], [], [owner_a]), validity_range: range(0, after) }
  !guarded(t, [treasury_input(1, 10)], cancel())
}

fn activates(next: ConfigDatum, lower: Int) -> Bool {
  let t = Transaction { ..tx([config_in(pending_cfg())], [], [config_output(next)], []), validity_range: range(lower, lower + 100) }
  guarded(t, [config_in(pending_cfg())], activate())
}

test anyone_activates_a_due_switch() {
  activates(switched_cfg(), after)
}

test activate_too_early() {
  !activates(switched_cfg(), after - 1)
}

test activate_changes_nothing_else() {
  and {
    !activates(ConfigDatum { ..switched_cfg(), paused: True }, after),
    !activates(ConfigDatum { ..switched_cfg(), logics: [other_script] }, after),
    !activates(pending_cfg(), after),
  }
}

test activate_without_a_switch() fail {
  let t = Transaction { ..tx([config_in(cfg_2_of_3())], [], [config_output(switched_cfg())], []), validity_range: range(after, after + 100) }
  guarded(t, [config_in(cfg_2_of_3())], activate())
}

test guard_refuses_every_logic_path() {
  let t = tx([treasury_input(1, 10)], [config_in(cfg_2_of_3())], [], [owner_a, owner_b, agent_key])
  let manage: Data = OwnerManage
  let pay: Data = AgentSpend { intent_hash: #"00" }
  list.all([manage, pay], fn(r) { !guarded(t, [treasury_input(1, 10)], r) })
}

test guard_refuses_a_mint() {
  let t = tx([treasury_input(1, 10)], [config_in(cfg_2_of_3())], [], [owner_a, owner_b])
  let r: Data = OwnerOverride
  let m: Data = ManageAllowances
  !guard.run(vault, upgrade_delay, Transaction { ..t, redeemers: [Pair(Spend(out_ref(1)), r), Pair(Mint(vault), m)] })
}

// What a config may name, and the logics' side -------------------------------

test a_config_names_one_to_four_logics() {
  let with = fn(l) { is_valid_config(ConfigDatum { ..cfg_2_of_3(), logics: l }) }
  and {
    with([logic_hash]),
    with([logic_hash, other_script, new_logic, #"3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e3e"]),
    !with([]),
    !with(list.repeat(logic_hash, 5)),
    !with([#"00"]),
  }
}

fn managed(next: ConfigDatum) -> Bool {
  owner.owner_manage(config_in(cfg_2_of_3()), vault, rewrite(cfg_2_of_3(), config_output(next), 100, [owner_a, owner_b]))
}

test owner_manage_keeps_the_logics_and_the_switch() {
  and {
    managed(ConfigDatum { ..cfg_2_of_3(), paused: True }),
    !managed(switched_cfg()),
    !managed(ConfigDatum { ..cfg_2_of_3(), pending: Some(Pending { logics: [new_logic], after: 100 + upgrade_delay }) }),
  }
}

test a_new_vault_starts_without_a_switch() {
  // The forwarder doesn't look: the owners' logic refuses it at creation.
  let t = fn(cfg) { tx([seed()], [], [config_output(cfg)], [owner_a, owner_b]) |> fixtures.with_mint(config_nft()) }
  owner.init_config(vault, t(cfg_2_of_3())) && !owner.init_config(vault, t(pending_cfg()))
}

test activate_writes_the_config_back_home() {
  let t = fn(next: Output) { Transaction { ..tx([config_in(pending_cfg())], [], [next], []), validity_range: range(after, after + 100) } }
  and {
    !guarded(t(Output { ..config_output(switched_cfg()), address: wallet(stranger) }), [config_in(pending_cfg())], activate()),
    !guarded(t(Output { ..config_output(switched_cfg()), reference_script: Some(logic_hash) }), [config_in(pending_cfg())], activate()),
  }
}

test activate_only_on_the_config() {
  // Even with the config switched correctly alongside, the redeemer on another input is refused.
  let t = Transaction { ..tx([treasury_input(1, 10), config_in(pending_cfg())], [], [config_output(switched_cfg())], []), validity_range: range(after, after + 100) }
  !guarded(t, [treasury_input(1, 10)], activate())
}

test the_guard_judges_a_tx_touching_no_vault() {
  // Its reward account can be swept: no vault input, no config needed.
  guard.run(vault, upgrade_delay, tx([], [], [], []))
}
