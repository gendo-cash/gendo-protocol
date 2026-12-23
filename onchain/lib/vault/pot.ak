//// Mission pots (v3): what an allowance's orders earn, waiting to return to
//// it. A pot is a plain UTxO at the vault's canonical address with no vault
//// token and a `PotDatum` naming the allowance; only order receivers make
//// them, and anyone can forge one with their own money. `Absorb` merges pots
//// into their allowance: exact value, same datum, no mint, no other vault
//// input. It only ever adds to the allowance, so anyone may submit it.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, blake2b_256}
use cardano/address.{Script}
use cardano/assets.{AssetName}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Spend, Transaction,
}
use vault/allowance.{allowance_token}
use vault/config.{canonical_address, find_config}
use vault/types.{Absorb, AllowanceDatum, AssetCap, PotDatum}

/// The hash a pot carries when its datum is a hash: `blake2b_256` over the
/// datum's bytes, as the ledger hashes it and as Minswap's `EODDatumHash`
/// names it. The on-chain encoding is Plutus's `serialiseData`.
pub fn pot_datum_hash(token: AssetName) -> ByteArray {
  blake2b_256(cbor.serialise(PotDatum { allowance: token }))
}

/// `Absorb` on one input of the vault. Every input of the tx at the vault's
/// credential is this allowance or a pot naming it; the allowance's handler
/// checks the lot. A pot's handler only requires the allowance to be absorbing.
pub fn absorb(
  own: Input,
  vault: ScriptHash,
  logic: ScriptHash,
  tx: Transaction,
) -> Bool {
  let holds_token =
    fn(i: Input) {
      i.output.address.payment_credential == Script(vault) && !dict.is_empty(
        assets.tokens(i.output.value, vault),
      )
    }
  if holds_token(own) {
    absorb_allowance(own, vault, logic, tx)
  } else {
    // A pot: the tx's one vault-token input must be absorbing too.
    expect [allowance] = list.filter(tx.inputs, holds_token)
    let absorbing: Data = Absorb
    expect
      pairs.get_first(tx.redeemers, Spend(allowance.output_reference)) == Some(
        absorbing,
      )
    True
  }
}

/// The allowance's side: everything about the tx. A single value, unchanged
/// datum, no vault-side effects, and every other vault input a pot of it.
fn absorb_allowance(
  own: Input,
  vault: ScriptHash,
  logic: ScriptHash,
  tx: Transaction,
) -> Bool {
  // Nothing else moves value or runs: a bare, zero run of the shared logic.
  expect tx.withdrawals == [Pair(Script(logic), 0)]
  expect assets.is_zero(tx.mint)
  expect tx.certificates == []
  expect tx.votes == []
  expect tx.proposal_procedures == []
  expect tx.treasury_donation == None
  // Pausing is literal here too: a paused vault's allowances don't change.
  expect !find_config(tx, vault).paused
  expect own.output.address == canonical_address(vault)
  let token = allowance_token(own.output.value, vault)
  expect InlineDatum(raw) = own.output.datum
  expect d: AllowanceDatum = raw
  // Absorb only reaches allowances whose owners opted in: anyone may submit
  // one, so everyone else's allowance UTxO stays out of its reach.
  expect d.reinvest
  let others =
    list.filter(
      tx.inputs,
      fn(i) {
        i.output.address.payment_credential == Script(vault) && i.output_reference != own.output_reference
      },
    )
  expect others != []
  // Exactly this allowance plus its pots, to the lovelace: nothing leaves,
  // nothing arrives from elsewhere; the fee comes from a key input.
  let total =
    list.foldl(
      others,
      own.output.value,
      fn(i, acc) {
        expect is_pot(i, vault, token, d.caps)
        assets.merge(acc, i.output.value)
      },
    )
  expect [continuing] =
    list.filter(
      tx.outputs,
      fn(o) { o.address.payment_credential == Script(vault) },
    )
  expect continuing.address == canonical_address(vault)
  expect continuing.value == total
  expect continuing.datum == InlineDatum(raw)
  expect continuing.reference_script == None
  True
}

/// A pot of this allowance: at the canonical address, no vault token, naming
/// the allowance, and holding only ADA and tokens the allowance has a cap
/// for. Anyone can make one; the token rule keeps a forged pot from pushing
/// junk into the allowance, whose value stays bounded by its `caps`.
fn is_pot(
  i: Input,
  vault: ScriptHash,
  token: AssetName,
  caps: List<AssetCap>,
) -> Bool {
  and {
    i.output.address == canonical_address(vault),
    dict.is_empty(assets.tokens(i.output.value, vault)),
    names_allowance(i.output, token),
    list.all(
      assets.flatten(assets.without_lovelace(i.output.value)),
      fn((p, n, _)) { list.any(caps, fn(c) { c.policy == p && c.name == n }) },
    ),
  }
}

/// The pot names this allowance: an inline `PotDatum`, or its hash (the shape
/// a Minswap receiver can carry, whose order holds only the hash).
fn names_allowance(o: Output, token: AssetName) -> Bool {
  when o.datum is {
    InlineDatum(raw) -> {
      expect p: PotDatum = raw
      p.allowance == token
    }
    DatumHash(h) -> h == pot_datum_hash(token)
    NoDatum -> False
  }
}
