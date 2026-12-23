//// Held payments (v3): what happens after an agent pays an untrusted payee.
//// A held payment is a plain UTxO at the vault's canonical address with a
//// `HeldDatum` and no vault token. Anyone may release it to its payee once
//// the hold has passed; any one owner may cancel it back to the vault.
//// A release may take several held payments in one tx (sharing its fixed
//// cost): each is paid by its own output, by position, so one output can
//// never satisfy two. A cancel spends exactly one. No other vault UTxO
//// (allowance, treasury, config) can ride along either way.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken_design_patterns/validity_range_normalization.{
  ClosedRange, ToPosInf, normalize_time_range,
}
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/transaction.{InlineDatum, Input, NoDatum, Output, Transaction}
use vault/config.{canonical_address, find_config}
use vault/types.{HeldDatum, max_releases}

/// What both paths require of the transaction (a Bool, never a discarded
/// binding: Aiken drops unused `let`s): this is the only vault-script input,
/// it holds no vault token, and nothing under the vault's policy is minted or
/// burned.
fn lone_held_input(own_input: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  and {
    list.length(
      list.filter(
        tx.inputs,
        fn(i) { i.output.address.payment_credential == Script(vault) },
      ),
    ) == 1,
    dict.is_empty(assets.tokens(own_input.output.value, vault)),
    dict.is_empty(assets.tokens(tx.mint, vault)),
  }
}

/// Some output carries exactly `value` to `address`, with no datum and no
/// reference script.
fn pays_exactly(tx: Transaction, address: Address, value: Assets) -> Bool {
  list.any(
    tx.outputs,
    fn(o: Output) {
      and {
        o.address == address,
        o.value == value,
        o.datum == NoDatum,
        o.reference_script == None,
      }
    },
  )
}

/// Output `o` carries `value` less `fee` lovelace to `address`, with no datum
/// and no reference script. Compared as lovelace and the rest apart: building
/// `value - fee` with `assets.add` costs every validator path (it is hoisted).
fn pays_less_fee(o: Output, address: Address, value: Assets, fee: Int) -> Bool {
  and {
    o.address == address,
    assets.lovelace_of(o.value) == assets.lovelace_of(value) - fee,
    assets.without_lovelace(o.value) == assets.without_lovelace(value),
    o.datum == NoDatum,
    o.reference_script == None,
  }
}

/// A held input's release fee, read from its datum's sixth field.
fn release_fee_of(i: Input) -> Int {
  expect InlineDatum(d) = i.output.datum
  expect [_, _, _, _, _, fee, ..] = builtin.snd_pair(builtin.un_constr_data(d))
  builtin.un_i_data(fee)
}

/// `Release`: anyone, once the hold has passed and the vault isn't paused. The
/// payee gets the held value less its release fee, and those fees all go to
/// the network: the tx fee is at least their sum, so nobody (the releaser
/// included) keeps any of it. Up to `max_releases` in one tx: every vault input
/// is a held payment (no vault token), and the k-th of them, in the tx's input
/// order, is paid by output k.
pub fn release(own_input: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  expect InlineDatum(raw) = own_input.output.datum
  expect h: HeldDatum = raw
  let lower =
    when normalize_time_range(tx.validity_range) is {
      ClosedRange { lower, .. } -> lower
      ToPosInf { lower } -> lower
      _ -> fail @"release needs a lower validity bound"
    }
  let held =
    list.filter(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == Script(vault) },
    )
  expect Some(k) = list.index_of(held, own_input)
  expect Some(out) = list.at(tx.outputs, k)
  and {
    list.length(held) <= max_releases,
    list.all(held, fn(i) { dict.is_empty(assets.tokens(i.output.value, vault)) }),
    dict.is_empty(assets.tokens(tx.mint, vault)),
    !find_config(tx, vault).paused,
    lower >= h.release_after,
    tx.fee >= list.foldl(held, 0, fn(i, n) { n + release_fee_of(i) }),
    pays_less_fee(out, h.payee, own_input.output.value, h.release_fee),
  }
}

/// `Cancel`: any one current owner, back to the vault's treasury, whole. It
/// only protects, so one owner suffices (like the emergency pause), and it
/// works while paused.
pub fn cancel(own_input: Input, vault: ScriptHash, tx: Transaction) -> Bool {
  let cfg = find_config(tx, vault)
  and {
    lone_held_input(own_input, vault, tx),
    when own_input.output.datum is {
      InlineDatum(raw) ->
        if raw is HeldDatum {
          True
        } else {
          False
        }
      _ -> False
    },
    list.any(cfg.owners, fn(k) { list.has(tx.extra_signatories, k) }),
    pays_exactly(tx, canonical_address(vault), own_input.output.value),
  }
}
