use apps/sundae/cancel.{cancel}
use apps/sundae/fixtures.{
  CancelCase, adapter, build_cancel, cancel_case, deadline, dep, extension,
  order_address, order_datum, order_input, order_value, our_order, refund,
  swap_b_to_a, token_name, token_policy, token_value,
} as sfx
use apps/sundae/types.{
  AnyOf, AtLeast, MultisigScript, OrderDatum, OrderExtension, Script, Self,
  Signature,
} as st
use cardano/address.{
  Address, Credential, Inline, Script as ScriptCred, VerificationKey,
}
use cardano/assets
use cardano/transaction.{DatumHash, Input, NoDatum, Output}
use vault/allowance_fixtures as afx
use vault/config.{canonical_address}
use vault/types.{PotDatum}
use vault/fixtures.{
  agent_key, key, other_script, out_ref, output, owner_a, owner_b, owner_c,
  plain_output, stranger, vault, wallet,
}

fn run(c: CancelCase) -> Bool {
  cancel(adapter, dep(), build_cancel(c))
}

/// Before the deadline, signed by these keys.
fn early(signers: List<ByteArray>) -> CancelCase {
  CancelCase {
    ..cancel_case(),
    lower: Some(deadline() - afx.hour),
    signers: signers,
  }
}

fn at(lower: Int) -> CancelCase {
  CancelCase { ..cancel_case(), lower: Some(lower) }
}

const b_amount: Int = 4_000_000

/// A second order of the same vault: TOKEN for ADA.
fn token_order() -> Input {
  order_input(1, token_value(b_amount), swap_b_to_a(b_amount, 1))
}

/// Our order, refunded in full, next to more order inputs and outputs.
fn with_extra(orders: List<Input>, outputs: List<Output>) -> CancelCase {
  CancelCase {
    ..cancel_case(),
    orders: [our_order(), ..orders],
    outputs: [refund(order_value()), ..outputs],
  }
}

fn only_order(d: OrderDatum) -> CancelCase {
  CancelCase { ..cancel_case(), orders: [order_input(0, order_value(), d)] }
}

fn vault_owners() -> MultisigScript {
  AtLeast {
    required: 2,
    scripts: [
      Signature { key_hash: owner_a },
      Signature { key_hash: owner_b },
      Signature { key_hash: owner_c },
    ],
  }
}

/// Another adapter's order: paid to a wallet, not yet expired, its agent
/// not signing.
fn theirs_datum() -> OrderDatum {
  OrderDatum {
    ..order_datum(),
    owner: AnyOf {
      scripts: [Script { script_hash: other_script }, vault_owners()],
    },
    destination: st.Fixed { address: wallet(stranger), datum: NoDatum },
    extension: extension(deadline() + afx.day),
  }
}

fn theirs_value() -> assets.Assets {
  assets.from_lovelace(77_000_000)
}

fn theirs() -> Input {
  order_input(5, theirs_value(), theirs_datum())
}

fn to_stranger(v: assets.Assets) -> Output {
  plain_output(wallet(stranger), v)
}

/// A second default order whose agent is `key(7)`.
fn two_agents() -> CancelCase {
  let e: Data = OrderExtension { deadline: deadline(), agent: key(7) }
  let d = OrderDatum { ..order_datum(), extension: e }
  CancelCase {
    ..with_extra([order_input(1, order_value(), d)], [refund(order_value())]),
    lower: Some(deadline() - afx.hour),
  }
}

const zero_hash: ByteArray =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// ---------------------------------------------------------------------------
// Who, and when

test cancel_after_deadline_by_anyone() {
  run(cancel_case())
}

test cancel_early_by_its_agent() {
  run(early([agent_key]))
}

test cancel_at_deadline_refused() fail {
  run(at(deadline()))
}

test cancel_one_slot_after_ok() {
  run(at(deadline() + 1))
}

test cancel_early_other_agent_refused() fail {
  // Another vault's agent, the canceller, and two of this vault's owners:
  // none is this order's agent (owners cancel with their own keys, not
  // through the adapter).
  run(early([key(7), stranger, owner_a, owner_b]))
}

test cancel_unbounded_lower_refused() fail {
  // No lower bound proves nothing about the time.
  run(CancelCase { ..cancel_case(), lower: None })
}

test cancel_unbounded_lower_by_agent_ok() {
  run(CancelCase { ..cancel_case(), lower: None, signers: [agent_key] })
}

test cancel_one_late_one_early_refused() fail {
  // Every order of ours must be cancellable, not just one.
  let later =
    OrderDatum { ..order_datum(), extension: extension(deadline() + afx.day) }
  run(
    with_extra([order_input(1, order_value(), later)], [refund(order_value())]),
  )
}

test cancel_early_two_agents_ok() {
  run(CancelCase { ..two_agents(), signers: [agent_key, key(7)] })
}

test cancel_early_two_agents_one_signs_refused() fail {
  run(CancelCase { ..two_agents(), signers: [agent_key] })
}

// ---------------------------------------------------------------------------
// Where the money goes

test cancel_two_orders_same_vault() {
  run(with_extra([token_order()], [refund(token_value(b_amount))]))
}

test cancel_refund_split_ok() {
  // The vault's refund may be spread over several plain outputs.
  let all = assets.lovelace_of(order_value())
  run(
    CancelCase {
      ..cancel_case(),
      outputs: [
        refund(assets.from_lovelace(1_000_000)),
        refund(assets.from_lovelace(all - 1_000_000)),
      ],
    },
  )
}

test cancel_two_vaults_refused() fail {
  // Each vault gets its own back, but one tx may only refund one vault.
  let elsewhere = canonical_address(other_script)
  let d =
    OrderDatum {
      ..order_datum(),
      destination: st.Fixed { address: elsewhere, datum: NoDatum },
    }
  run(
    with_extra(
      [order_input(1, order_value(), d)],
      [plain_output(elsewhere, order_value())],
    ),
  )
}

test cancel_two_vaults_all_to_one_refused() fail {
  // Both orders' value paid to one vault: the other vault would lose its
  // order to it.
  let elsewhere = canonical_address(other_script)
  let d =
    OrderDatum {
      ..order_datum(),
      destination: st.Fixed { address: elsewhere, datum: NoDatum },
    }
  run(
    with_extra(
      [order_input(1, order_value(), d)],
      [refund(order_value())],
    ),
  )
}

test cancel_self_destination_refused() fail {
  run(only_order(OrderDatum { ..order_datum(), destination: Self }))
}

test cancel_paid_elsewhere_refused() fail {
  run(CancelCase { ..cancel_case(), outputs: [to_stranger(order_value())] })
}

test cancel_refund_to_vault_with_stake_refused() fail {
  // The vault's payment credential with another stake credential is not
  // the vault's address.
  let staked =
    Address {
      payment_credential: ScriptCred(vault),
      stake_credential: Some(Inline(VerificationKey(stranger))),
    }
  run(
    CancelCase {
      ..cancel_case(),
      outputs: [plain_output(staked, order_value())],
    },
  )
}

test cancel_short_refund_refused() fail {
  let short = assets.from_lovelace(assets.lovelace_of(order_value()) - 1)
  run(CancelCase { ..cancel_case(), outputs: [refund(short)] })
}

test cancel_short_token_refused() fail {
  // Extra lovelace doesn't make up for a missing token.
  let short =
    assets.from_lovelace(assets.lovelace_of(token_value(b_amount)) + 10_000_000)
      |> assets.merge(assets.from_asset(token_policy, token_name, b_amount - 1))
  run(
    CancelCase {
      ..cancel_case(),
      orders: [token_order()],
      outputs: [refund(short)],
    },
  )
}

test cancel_token_refund_ok() {
  run(
    CancelCase {
      ..cancel_case(),
      orders: [token_order()],
      outputs: [refund(token_value(b_amount))],
    },
  )
}

test cancel_two_orders_one_refund_refused() fail {
  // Both orders' values are owed, not the larger one.
  run(with_extra([order_input(1, order_value(), order_datum())], []))
}

test cancel_refund_with_datum_refused() fail {
  run(
    CancelCase {
      ..cancel_case(),
      outputs: [output(canonical_address(vault), order_value(), Void)],
    },
  )
}

test cancel_refund_with_datum_hash_refused() fail {
  let o = Output { ..refund(order_value()), datum: DatumHash(zero_hash) }
  run(CancelCase { ..cancel_case(), outputs: [o] })
}

// ---------------------------------------------------------------------------
// Which orders are ours

test cancel_no_owned_order_refused() fail {
  // An agent trade's tx carrying Cancel in place of Place: no order of ours
  // is spent, so Place's checks would be skipped. It must fail.
  cancel(adapter, dep(), sfx.build(sfx.case()))
}

test cancel_no_orders_refused() fail {
  run(CancelCase { ..cancel_case(), orders: [] })
}

test cancel_only_orders_not_ours_refused() fail {
  run(
    CancelCase {
      ..cancel_case(),
      orders: [theirs()],
      outputs: [to_stranger(theirs_value())],
    },
  )
}

test cancel_ignores_orders_not_ours() {
  // Another adapter's order, paid to a wallet, unexpired and unsigned: its
  // value isn't owed to our vault, and its destination and deadline don't
  // count against ours.
  run(with_extra([theirs()], [to_stranger(theirs_value())]))
}

test cancel_ignores_orders_owned_by_a_key() {
  let d =
    OrderDatum { ..theirs_datum(), owner: Signature { key_hash: stranger } }
  run(
    with_extra(
      [order_input(5, theirs_value(), d)],
      [to_stranger(theirs_value())],
    ),
  )
}

test cancel_ignores_datum_hash_orders() {
  // Our orders always carry an inline datum (place.ak checks it).
  let i = theirs()
  let o = Output { ..i.output, datum: DatumHash(zero_hash) }
  run(with_extra([Input { ..i, output: o }], [to_stranger(theirs_value())]))
}

test cancel_ours_anywhere_in_any_of() fail {
  // Our script second in the AnyOf still makes it ours: paying it
  // elsewhere fails.
  let d =
    OrderDatum {
      ..order_datum(),
      owner: AnyOf { scripts: [vault_owners(), Script { script_hash: adapter }] },
    }
  run(
    with_extra(
      [order_input(1, order_value(), d)],
      [to_stranger(order_value())],
    ),
  )
}

test cancel_ours_at_any_order_address() fail {
  // An order at the order script with a stake credential is still ours.
  let i = our_order()
  let staked =
    Address {
      ..order_address(),
      stake_credential: Some(Inline(VerificationKey(stranger))),
    }
  let o = Output { ..i.output, address: staked }
  run(
    with_extra(
      [Input { output_reference: out_ref(101), output: o }],
      [to_stranger(order_value())],
    ),
  )
}

test cancel_ignores_other_scripts() {
  // An order-shaped UTxO at another script is no SundaeSwap order.
  let i = our_order()
  let o =
    Output {
      ..i.output,
      address: Address {
        ..order_address(),
        payment_credential: ScriptCred(other_script),
      },
    }
  run(
    with_extra(
      [Input { output_reference: out_ref(101), output: o }],
      [to_stranger(order_value())],
    ),
  )
}

// ---------------------------------------------------------------------------
// What ours must decode as

type NotAnOrder {
  pool_ident: Int,
  owner: MultisigScript,
  max_protocol_fee: Int,
  destination: Int,
  details: Int,
  extension: Int,
}

test cancel_bad_extension_refused() fail {
  run(only_order(OrderDatum { ..order_datum(), extension: Void }))
}

test cancel_bad_datum_refused() fail {
  // Our owner, but not an OrderDatum.
  let d: Data =
    NotAnOrder {
      pool_ident: 0,
      owner: sfx.owner(),
      max_protocol_fee: 0,
      destination: 0,
      details: 0,
      extension: 0,
    }
  let o = output(order_address(), order_value(), d)
  run(
    CancelCase {
      ..cancel_case(),
      orders: [Input { output_reference: out_ref(100), output: o }],
    },
  )
}

// ---------------------------------------------------------------------------
// No other withdrawal (Ruling 11)

fn ours_plus(w: Pair<Credential, Int>) -> CancelCase {
  CancelCase {
    ..cancel_case(),
    withdrawals: [Pair(ScriptCred(adapter), 0), w],
  }
}

test cancel_with_second_withdrawal_refused() fail {
  // Another adapter with the same rule owns a second order of the same
  // vault; both adapters' withdrawals ride along and one refund is shared.
  // Each check alone sees its order paid in full, but the vault gets one
  // order's value back for two.
  let second =
    OrderDatum {
      ..order_datum(),
      owner: AnyOf {
        scripts: [Script { script_hash: other_script }, vault_owners()],
      },
    }
  run(
    CancelCase {
      ..ours_plus(Pair(ScriptCred(other_script), 0)),
      orders: [our_order(), order_input(1, order_value(), second)],
      outputs: [refund(order_value())],
    },
  )
}

test cancel_second_order_alone_ok() {
  // The same two orders with only our withdrawal: theirs isn't cancellable
  // through us, so the shared refund pays ours alone.
  let second =
    OrderDatum {
      ..order_datum(),
      owner: AnyOf {
        scripts: [Script { script_hash: other_script }, vault_owners()],
      },
    }
  run(
    CancelCase {
      ..cancel_case(),
      orders: [our_order(), order_input(1, order_value(), second)],
      outputs: [refund(order_value())],
    },
  )
}

test cancel_with_minswap_expiry_withdrawal_refused() fail {
  // Any other script's withdrawal, such as Minswap's expired-order cancel.
  run(ours_plus(Pair(ScriptCred(key(9)), 0)))
}

test cancel_with_key_withdrawal_refused() fail {
  run(ours_plus(Pair(VerificationKey(stranger), 1_000_000)))
}

test cancel_without_our_withdrawal_refused() fail {
  run(
    CancelCase {
      ..cancel_case(),
      withdrawals: [Pair(ScriptCred(other_script), 0)],
    },
  )
}

// ---------------------------------------------------------------------------
// A reinvesting order: the refund is a pot, its destination datum kept.

fn pot_order() -> OrderDatum {
  sfx.reinvest_order(order_datum())
}

fn pot_refund(value: assets.Assets) -> Output {
  output(canonical_address(vault), value, PotDatum { allowance: afx.token() })
}

test reinvest_order_refunds_as_a_pot() {
  let c = only_order(pot_order())
  run(CancelCase { ..c, outputs: [pot_refund(order_value())] })
}

test reinvest_order_refund_as_treasury_refused() fail {
  // A plain output: it would strand the proceeds in the owners' treasury.
  let c = only_order(pot_order())
  run(CancelCase { ..c, outputs: [refund(order_value())] })
}

test plain_order_refund_as_a_pot_refused() fail {
  run(CancelCase { ..cancel_case(), outputs: [pot_refund(order_value())] })
}

test reinvest_and_plain_orders_in_one_cancel_refused() fail {
  // One cancel, one destination: address and datum.
  run(CancelCase { ..cancel_case(), orders: [our_order(), order_input(1, order_value(), pot_order())], outputs: [refund(order_value()), pot_refund(order_value())] })
}

test reinvest_refund_short_refused() fail {
  let c = only_order(pot_order())
  run(CancelCase { ..c, outputs: [pot_refund(assets.merge(order_value(), assets.from_lovelace(-1)))] })
}
