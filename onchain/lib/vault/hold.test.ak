use aiken/interval.{Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity}
use aiken/collection/list
use cardano/assets.{Assets}
use cardano/transaction.{Input, Output, Transaction, placeholder}
use vault/allowance_fixtures.{
  allowance_input, closed, default, held_datum, held_release_fee, intent,
  release_ok, token, untrusted,
}
use vault/config.{canonical_address}
use vault/fixtures.{
  ada, agent_key, cfg_2_of_3, config_input, other_script, out_ref, output,
  owner_a, owner_c, plain_output, stranger, treasury_input, vault, wallet,
  wallet_with_stake,
}
use vault/via_logic.{cancel, release}
use vault/types.{ConfigDatum, HeldDatum, max_releases}

// ---------------------------------------------------------------------------
// A held payment of 5 ADA to `untrusted()`, releasable from `release_ok()`.

fn held_value() -> Assets {
  ada(5)
}

fn held_in(n: Int, value: Assets, datum: Data) -> Input {
  Input {
    output_reference: out_ref(n),
    output: output(canonical_address(vault), value, datum),
  }
}

fn held_input() -> Input {
  held_in(50, held_value(), held_datum(untrusted(), release_ok()))
}

/// What the payee gets: the held value less the release fee it carries.
fn payee_value() -> Assets {
  assets.add(held_value(), assets.ada_policy_id, assets.ada_asset_name, -held_release_fee)
}

fn to_payee() -> Output {
  plain_output(untrusted(), payee_value())
}

fn to_vault() -> Output {
  plain_output(canonical_address(vault), held_value())
}

fn hold_tx(
  inputs: List<Input>,
  cfg: ConfigDatum,
  outputs: List<Output>,
  signers: List<ByteArray>,
  lower: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: inputs,
    reference_inputs: [config_input(cfg)],
    outputs: outputs,
    extra_signatories: signers,
    fee: held_release_fee,
    validity_range: closed(lower, lower + 10 * 60_000),
  }
}

fn releasing(outputs: List<Output>) -> Transaction {
  hold_tx([held_input()], cfg_2_of_3(), outputs, [], release_ok())
}

fn cancelling(outputs: List<Output>, signers: List<ByteArray>) -> Transaction {
  hold_tx([held_input()], cfg_2_of_3(), outputs, signers, release_ok() - 60_000)
}

// ===========================================================================
// Release: anyone, after the hold, pays the payee exactly.

test release_after_deadline_ok() {
  release(held_input(), vault, releasing([to_payee()]))
}

test release_with_open_upper_bound_ok() {
  let t = releasing([to_payee()])
  release(
    held_input(),
    vault,
    Transaction {
      ..t,
      validity_range: Interval {
        lower_bound: IntervalBound { bound_type: Finite(release_ok()), is_inclusive: True },
        upper_bound: IntervalBound { bound_type: PositiveInfinity, is_inclusive: True },
      },
    },
  )
}

test release_before_deadline_rejected() fail {
  release(
    held_input(),
    vault,
    hold_tx([held_input()], cfg_2_of_3(), [to_payee()], [], release_ok() - 1),
  )
}

test release_open_lower_bound_rejected() fail {
  let t = releasing([to_payee()])
  release(
    held_input(),
    vault,
    Transaction {
      ..t,
      validity_range: Interval {
        lower_bound: IntervalBound { bound_type: NegativeInfinity, is_inclusive: True },
        upper_bound: IntervalBound { bound_type: PositiveInfinity, is_inclusive: True },
      },
    },
  )
}

test release_to_other_address_rejected() fail {
  release(held_input(), vault, releasing([plain_output(wallet(owner_a), payee_value())]))
}

test release_to_payee_with_other_stake_rejected() fail {
  release(held_input(), vault, releasing([plain_output(wallet_with_stake(stranger, owner_a), payee_value())]))
}

test release_short_value_rejected() fail {
  release(held_input(), vault, releasing([plain_output(untrusted(), ada(4))]))
}

test release_output_with_datum_rejected() fail {
  release(held_input(), vault, releasing([output(untrusted(), payee_value(), 42)]))
}

test release_two_held_one_output_rejected() fail {
  let second = held_in(51, held_value(), held_datum(untrusted(), release_ok()))
  release(
    held_input(),
    vault,
    hold_tx([held_input(), second], cfg_2_of_3(), [to_payee()], [], release_ok()),
  )
}

test release_with_allowance_input_rejected() fail {
  release(
    held_input(),
    vault,
    hold_tx([held_input(), allowance_input(default())], cfg_2_of_3(), [to_payee()], [], release_ok()),
  )
}

test release_with_treasury_input_rejected() fail {
  release(
    held_input(),
    vault,
    hold_tx([held_input(), treasury_input(52, 40)], cfg_2_of_3(), [to_payee()], [], release_ok()),
  )
}

test release_held_holding_vault_token_rejected() fail {
  let value = assets.merge(held_value(), assets.from_asset(vault, "zz", 1))
  let input = held_in(50, value, held_datum(untrusted(), release_ok()))
  release(
    input,
    vault,
    hold_tx([input], cfg_2_of_3(), [plain_output(untrusted(), assets.add(value, assets.ada_policy_id, assets.ada_asset_name, -held_release_fee))], [], release_ok()),
  )
}

test release_of_non_held_utxo_rejected() fail {
  let input = held_in(50, held_value(), 42)
  release(input, vault, hold_tx([input], cfg_2_of_3(), [to_payee()], [], release_ok()))
}

test release_while_paused_rejected() fail {
  release(
    held_input(),
    vault,
    hold_tx([held_input()], ConfigDatum { ..cfg_2_of_3(), paused: True }, [to_payee()], [], release_ok()),
  )
}

test release_minting_vault_token_rejected() fail {
  let t = releasing([to_payee()])
  release(held_input(), vault, Transaction { ..t, mint: assets.from_asset(vault, "zz", 1) })
}

// ===========================================================================
// Cancel: any one owner, back to the vault, whole.

test cancel_by_one_owner_ok() {
  // owner_c alone, in a 2-of-3 vault: cancelling only protects.
  cancel(held_input(), vault, cancelling([to_vault()], [owner_c]))
}

test cancel_while_paused_ok() {
  cancel(
    held_input(),
    vault,
    hold_tx([held_input()], ConfigDatum { ..cfg_2_of_3(), paused: True }, [to_vault()], [owner_a], release_ok() - 60_000),
  )
}

test cancel_by_stranger_rejected() fail {
  cancel(held_input(), vault, cancelling([to_vault()], [stranger, agent_key]))
}

test cancel_to_other_address_rejected() fail {
  cancel(held_input(), vault, cancelling([plain_output(wallet(owner_c), held_value())], [owner_c]))
}

test cancel_short_value_rejected() fail {
  cancel(held_input(), vault, cancelling([plain_output(canonical_address(vault), ada(4))], [owner_c]))
}

test cancel_output_with_datum_rejected() fail {
  cancel(held_input(), vault, cancelling([output(canonical_address(vault), held_value(), 42)], [owner_c]))
}

test cancel_two_held_one_output_rejected() fail {
  let second = held_in(51, held_value(), held_datum(untrusted(), release_ok()))
  cancel(
    held_input(),
    vault,
    hold_tx([held_input(), second], cfg_2_of_3(), [to_vault()], [owner_c], release_ok() - 60_000),
  )
}

test cancel_minting_vault_token_rejected() fail {
  let t = cancelling([to_vault()], [owner_c])
  cancel(held_input(), vault, Transaction { ..t, mint: assets.from_asset(vault, "zz", 1) })
}

// The datum's fields other than payee and release time don't decide release:
// a held payment is released as written.
test release_ignores_agent_and_intent_fields() {
  let d = HeldDatum { ..held_datum(untrusted(), release_ok()), agent: stranger, intent_hash: intent, allowance: token() }
  let input = held_in(50, held_value(), d)
  release(input, vault, hold_tx([input], cfg_2_of_3(), [to_payee()], [], release_ok()))
}

test cancel_of_non_held_utxo_rejected() fail {
  let input = held_in(50, held_value(), 42)
  cancel(input, vault, hold_tx([input], cfg_2_of_3(), [to_vault()], [owner_c], release_ok() - 60_000))
}

test cancel_held_holding_vault_token_rejected() fail {
  let value = assets.merge(held_value(), assets.from_asset(vault, "zz", 1))
  let input = held_in(50, value, held_datum(untrusted(), release_ok()))
  cancel(input, vault, hold_tx([input], cfg_2_of_3(), [plain_output(canonical_address(vault), value)], [owner_c], release_ok() - 60_000))
}

test release_output_with_ref_script_rejected() fail {
  release(held_input(), vault, releasing([Output { ..to_payee(), reference_script: Some(#"00") }]))
}

// ===========================================================================
// The release fee a held payment carries (spec 3.9).

test release_pays_value_minus_fee() {
  release(held_input(), vault, releasing([to_payee()]))
}

test release_paying_full_value_rejected() fail {
  release(held_input(), vault, releasing([plain_output(untrusted(), held_value())]))
}

test release_keeping_more_than_fee_rejected() fail {
  let less = assets.add(payee_value(), assets.ada_policy_id, assets.ada_asset_name, -1)
  release(held_input(), vault, releasing([plain_output(untrusted(), less)]))
}

test release_fee_below_release_fee_rejected() fail {
  // The whole release fee goes to the network: nobody can keep part of it.
  release(held_input(), vault, Transaction { ..releasing([to_payee()]), fee: held_release_fee - 1 })
}

test cancel_returns_whole_value_with_fee() {
  cancel(held_input(), vault, cancelling([to_vault()], [owner_c]))
}

test release_with_a_token_passes_it_on() {
  // A held payment of ADA and a token: the payee gets the token and the ADA less the release fee.
  let token = assets.from_asset(other_script, "tt", 7)
  let input = held_in(50, assets.merge(held_value(), token), held_datum(untrusted(), release_ok()))
  release(input, vault, hold_tx([input], cfg_2_of_3(), [plain_output(untrusted(), assets.merge(payee_value(), token))], [], release_ok()))
}

test release_dropping_a_token_rejected() fail {
  let token = assets.from_asset(other_script, "tt", 7)
  let input = held_in(50, assets.merge(held_value(), token), held_datum(untrusted(), release_ok()))
  release(input, vault, hold_tx([input], cfg_2_of_3(), [plain_output(untrusted(), payee_value())], [], release_ok()))
}

test cancel_output_with_ref_script_rejected() fail {
  cancel(held_input(), vault, cancelling([Output { ..to_vault(), reference_script: Some(#"00") }], [owner_c]))
}

// ===========================================================================
// Releasing several held payments in one tx: each paid by its own output.

/// `n` held payments of 5, 6, 7... ADA, and their payee outputs in input order.
fn batch(n: Int) -> (List<Input>, List<Output>) {
  let ins =
    list.map(
      list.range(0, n - 1),
      fn(i) { held_in(60 + i, ada(5 + i), held_datum(untrusted(), release_ok())) },
    )
  let outs =
    list.map(
      ins,
      fn(i) { plain_output(untrusted(), assets.add(i.output.value, assets.ada_policy_id, assets.ada_asset_name, -held_release_fee)) },
    )
  (ins, outs)
}

fn releasing_all(ins: List<Input>, outs: List<Output>, fee: Int) -> Bool {
  let t = Transaction { ..hold_tx(ins, cfg_2_of_3(), outs, [], release_ok()), fee: fee }
  list.all(ins, fn(i) { release(i, vault, t) })
}

test release_two_together_ok() {
  let (ins, outs) = batch(2)
  releasing_all(ins, outs, 2 * held_release_fee)
}

test release_together_outputs_in_input_order() fail {
  let (ins, outs) = batch(2)
  releasing_all(ins, list.reverse(outs), 2 * held_release_fee)
}

test release_together_fee_covers_every_release() fail {
  let (ins, outs) = batch(2)
  releasing_all(ins, outs, 2 * held_release_fee - 1)
}

test release_together_at_most_max() fail {
  let (ins, outs) = batch(max_releases + 1)
  releasing_all(ins, outs, (max_releases + 1) * held_release_fee)
}

test bench_release_max_batch() {
  let (ins, outs) = batch(max_releases)
  let t = Transaction { ..hold_tx(ins, cfg_2_of_3(), outs, [], release_ok()), fee: max_releases * held_release_fee }
  // The tx runs the logic once over every held input.
  expect [first, ..] = ins
  release(first, vault, t)
}
