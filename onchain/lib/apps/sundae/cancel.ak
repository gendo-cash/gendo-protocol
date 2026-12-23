//// The SundaeSwap V3 adapter's check for cancelling orders (spec decision 9).
////
//// SundaeSwap's order validator cancels an order once its owner is
//// satisfied, and our orders' owner is `AnyOf [Script(adapter), owners]`:
//// any tx with a withdrawal from this adapter satisfies the owner of EVERY
//// order the adapter owns, across all vaults. So this check polices every
//// such order in the tx: each one may be cancelled (expired, or signed by
//// its own agent), and all of them go back, in full, to the one vault they
//// came from, with no other withdrawal in the tx. (The owners' own keys
//// cancel without the adapter.)

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite, IntervalBoundType}
use apps/sundae/types.{Deployment, Fixed, OrderDatum, OrderExtension, Script}
use cardano/address.{Address, Script as ScriptCred}
use cardano/assets.{Assets}
use cardano/transaction.{Datum, InlineDatum, Input, Transaction}

pub fn cancel(own: ScriptHash, dep: Deployment, tx: Transaction) -> Bool {
  let me: Data = Script { script_hash: own }
  let ours = list.filter_map(tx.inputs, fn(i) { ours(i, me, dep) })
  when ours is {
    // At least one order of ours: without it nothing below is checked (an
    // agent trade's tx carrying Cancel in place of Place would pass).
    [] -> False
    [(first, _), ..] -> {
      // One destination for them all: one vault and one datum, so that no
      // vault's refund pays for another's and no plain order's refund
      // counts as a pot's.
      let home = destination(first)
      let lower = tx.validity_range.lower_bound.bound_type
      // Each order on its own, as a result of its own that the final `and`
      // requires. Kept out of the fold that sums the values below: checks
      // there would run only for as long as the sum is used (Aiken drops an
      // unused binding, and every `expect` inside it).
      let each_cancellable =
        list.all(
          ours,
          fn((od, _)) {
            and {
              destination(od) == home,
              cancellable(od, lower, tx.extra_signatories),
            }
          },
        )
      let owed =
        list.foldl(ours, assets.zero, fn((_, value), acc) { assets.merge(acc, value) })
      // What reaches that destination, with its datum: plain treasury, or
      // a reinvesting order's pot.
      let paid =
        list.foldl(
          tx.outputs,
          assets.zero,
          fn(o, acc) {
            if o.address == home.1st && o.datum == home.2nd {
              assets.merge(acc, o.value)
            } else {
              acc
            }
          },
        )
      and {
        sole_withdrawal(tx, own),
        each_cancellable,
        covers(paid, owed),
      }
    }
  }
}

/// Our withdrawal is the tx's only one. Another script checking "its"
/// orders the same way (another adapter, Minswap's expired-order cancel)
/// could otherwise count the same refund output: one refund would pay for
/// two orders and the builder would keep the other's value.
fn sole_withdrawal(tx: Transaction, own: ScriptHash) -> Bool {
  when tx.withdrawals is {
    [Pair(only, _)] -> only == ScriptCred(own)
    _ -> False
  }
}

/// Expired (the whole validity range after the deadline; an unbounded lower
/// bound can't show that), or signed by its own agent. Its extension must
/// decode.
fn cancellable(
  od: OrderDatum,
  lower: IntervalBoundType,
  signers: List<VerificationKeyHash>,
) -> Bool {
  expect ext: OrderExtension = od.extension
  let expired =
    when lower is {
      Finite(t) -> t > ext.deadline
      _ -> False
    }
  expired || list.has(signers, ext.agent)
}

/// A fixed address and its datum (none, or a reinvesting order's pot);
/// `Self` (back to the order script) is refused.
fn destination(od: OrderDatum) -> (Address, Datum) {
  expect Fixed { address, datum } = od.destination
  (address, datum)
}

/// An order of ours: at the order script (any stake credential), with an
/// inline datum whose owner is an `AnyOf` naming this adapter. Its datum
/// must then decode. Other orders are none of our business: their owners
/// don't name us, so our withdrawal doesn't satisfy them.
fn ours(i: Input, me: Data, dep: Deployment) -> Option<(OrderDatum, Assets)> {
  let o = i.output
  if o.address.payment_credential == ScriptCred(dep.order_script) {
    when o.datum is {
      InlineDatum(raw) ->
        if owned_by(raw, me) {
          expect od: OrderDatum = raw
          Some((od, o.value))
        } else {
          None
        }
      _ -> None
    }
  } else {
    None
  }
}

/// The datum's second field (`owner`) is `AnyOf` (constructor 2) listing
/// `me`. Read off the raw data so that an order of ours whose datum doesn't
/// decode is refused rather than skipped. A datum at the order script that
/// isn't a constructor with at least two fields, or an owner that isn't a
/// constructor, or an `AnyOf` without one list, fails the tx: we can't tell
/// whether it's ours, and refusing only costs whoever built the cancel.
fn owned_by(raw: Data, me: Data) -> Bool {
  let Pair(_, datum_fields) = builtin.un_constr_data(raw)
  expect [_, owner, ..] = datum_fields
  let Pair(index, fields) = builtin.un_constr_data(owner)
  if index == 2 {
    expect [scripts] = fields
    list.has(builtin.un_list_data(scripts), me)
  } else {
    False
  }
}

/// Every policy and asset name of `owed`, lovelace included, is paid at
/// least in full.
fn covers(paid: Assets, owed: Assets) -> Bool {
  list.all(
    assets.flatten(assets.merge(paid, assets.negate(owed))),
    fn((_, _, q)) { q >= 0 },
  )
}
