use aiken/collection/list
use aiken/interval.{Interval, IntervalBound, PositiveInfinity}
use aiken/primitive/bytearray
use apps/sundae/fixtures.{
  Case, adapter, ada_value, ask_fee, bid_fee, case, dep, deposit, extension,
  floor_a_to_b, floor_b_to_a, floor_of, ident, listed_ident, offer, order,
  order_datum, order_value, order_with, owner, pair_ident, pool_address,
  pool_datum, pool_datum_for, pool_input, pool_nft, protocol_fee,
  protocol_fees, reserve_a, reserve_b, settings, swap_a_to_b, swap_b_to_a,
  takes, token_name, token_policy, token_value, unlisted_ident, upper,
  with_order, with_settings,
} as sfx
use apps/sundae/place.{place}
use apps/sundae/types.{
  AnyOf, AnyPool, AtLeast, Before, Deposit, Fixed, OnlyPools, OrderDatum,
  PoolDatum, Script, Self, Signature, SundaeSettings, Swap, pool_nft_prefix,
} as st
use cardano/address.{Address, Inline, Script as ScriptCred, VerificationKey}
use cardano/assets
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Transaction,
}
use vault/config
use vault/allowance_fixtures as afx
use vault/config.{canonical_address}
use vault/fixtures.{
  other_script, out_ref, output, owner_a, owner_b, owner_c, stranger,
  treasury_input, vault, wallet,
}
use vault/types.{AppConfig}

fn run(c: Case) -> Bool {
  place(adapter, dep(), sfx.build(c))
}

fn only(o: Output) -> Case {
  Case { ..case(), orders: [o] }
}

/// The default order with the minimum rewritten.
fn with_minimum(minimum: Int) -> Case {
  with_order(fn(_d) { swap_a_to_b(offer, minimum) })
}

const b_amount: Int = 4_000_000

fn b_to_a() -> Output {
  order_with(
    token_value(b_amount),
    swap_b_to_a(b_amount, floor_b_to_a(b_amount)),
  )
}

/// A genuine pool the default settings don't list, and an order in it.
fn unlisted(pools: st.Pools) -> Case {
  let o =
    order(OrderDatum { ..order_datum(), pool_ident: Some(unlisted_ident) })
  Case {
    ..with_settings(SundaeSettings { ..settings(), pools: pools }),
    orders: [o],
    pools: [pool_input(unlisted_ident, pool_datum_for(unlisted_ident))],
  }
}

fn owner_with(scripts: List<st.MultisigScript>) -> Case {
  with_order(fn(d) { OrderDatum { ..d, owner: AnyOf { scripts } } })
}

fn pool_with_value(v: assets.Assets) -> Input {
  let i = pool_input(ident, pool_datum())
  Input { ..i, output: Output { ..i.output, value: v } }
}

// ---------------------------------------------------------------------------
// Honest orders

test place_ok() {
  run(case())
}

test place_ok_b_to_a() {
  run(only(b_to_a()))
}

test place_ok_any_pool() {
  run(unlisted(AnyPool))
}

test place_ok_three_orders() {
  let o = order(order_datum())
  run(Case { ..case(), orders: [o, b_to_a(), o] })
}

test place_ok_token_pair() {
  // A pool with no ADA side: its protocol fees are not taken off either
  // reserve (SundaeSwap's process.ak only subtracts them from an ADA asset A).
  let other = "OTHER"
  let p =
    PoolDatum {
      ..pool_datum_for(pair_ident),
      assets: ((token_policy, other), (token_policy, token_name)),
    }
  let value =
    assets.from_lovelace(protocol_fees + 2_000_000)
      |> assets.merge(assets.from_asset(token_policy, other, reserve_a))
      |> assets.merge(assets.from_asset(token_policy, token_name, reserve_b))
      |> assets.merge(pool_nft(pair_ident))
  let pool = Input { output_reference: out_ref(501), output: output(pool_address(), value, p) }
  let minimum = floor_of(takes(b_amount, reserve_a, reserve_b, bid_fee))
  let d =
    OrderDatum {
      ..order_datum(),
      pool_ident: Some(pair_ident),
      details: Swap {
        offer: (token_policy, other, b_amount),
        min_received: (token_policy, token_name, minimum),
      },
    }
  let v =
    assets.from_lovelace(protocol_fee + deposit)
      |> assets.merge(assets.from_asset(token_policy, other, b_amount))
  run(
    Case {
      ..with_settings(SundaeSettings { ..settings(), pools: AnyPool }),
      orders: [order_with(v, d)],
      pools: [pool],
    },
  )
}

// ---------------------------------------------------------------------------
// The allowance and the vault's app config

test two_inputs() fail {
  // The allowance first, so a check that only reads the first input passes.
  let t = sfx.build(case())
  place(
    adapter,
    dep(),
    Transaction {
      ..t,
      inputs: [sfx.allowance_input([sfx.app_name]), treasury_input(3, 10)],
    },
  )
}

test app_not_granted() fail {
  run(Case { ..case(), granted: [] })
}

test other_apps_settings_are_not_ours() fail {
  // A laxer app (any pool) listed first under another adapter, and granted:
  // the order must still be judged by this adapter's own settings, which
  // don't list its pool.
  let c = unlisted(settings().pools)
  let lax: Data = SundaeSettings { ..settings(), pools: AnyPool }
  let other = AppConfig { name: "lax", adapter: other_script, order_script: sfx.order_script, settings: lax }
  run(Case { ..c, granted: ["lax", sfx.app_name], apps: [other, ..c.apps] })
}

test allowance_token_twice() fail {
  let t = sfx.build(case())
  expect [a] = t.inputs
  let v = assets.merge(a.output.value, assets.from_asset(vault, afx.token(), 1))
  place(adapter, dep(), Transaction { ..t, inputs: [Input { ..a, output: Output { ..a.output, value: v } }] })
}

test config_order_script_mismatch() fail {
  let s: Data = settings()
  run(Case { ..case(), apps: [AppConfig { ..sfx.app(s), order_script: other_script }] })
}

// ---------------------------------------------------------------------------
// Settings (owners' rules)

test settings_too_many_pools() fail {
  run(
    with_settings(
      SundaeSettings {
        ..settings(),
        pools: OnlyPools([#"01", #"02", #"03", #"04", #"05", #"06", #"07", #"08", ident]),
      },
    ),
  )
}

test settings_slippage_over_max() fail {
  run(with_settings(SundaeSettings { ..settings(), max_slippage_bps: 2001 }))
}

// ---------------------------------------------------------------------------
// The tx's shape

test no_upper_bound() fail {
  let t = sfx.build(case())
  let open =
    Interval {
      lower_bound: t.validity_range.lower_bound,
      upper_bound: IntervalBound { bound_type: PositiveInfinity, is_inclusive: True },
    }
  place(adapter, dep(), Transaction { ..t, validity_range: open })
}

test no_orders() fail {
  run(Case { ..case(), orders: [] })
}

test four_orders() fail {
  let o = order(order_datum())
  run(Case { ..case(), orders: [o, o, o, o] })
}

test order_off_address_stake() {
  let o = order(order_datum())
  let staked =
    Address {
      payment_credential: ScriptCred(sfx.order_script),
      stake_credential: Some(Inline(VerificationKey(stranger))),
    }
  !run(only(Output { ..o, address: staked }))
}

test order_ref_script() fail {
  let o = order(order_datum())
  run(only(Output { ..o, reference_script: Some(other_script) }))
}

// ---------------------------------------------------------------------------
// The owner: exactly AnyOf [Script(adapter), AtLeast(threshold, owners)]

test owner_wrong_threshold() fail {
  owner_with(
    [
      Script { script_hash: adapter },
      AtLeast {
        required: 1,
        scripts: [
          Signature { key_hash: owner_a },
          Signature { key_hash: owner_b },
          Signature { key_hash: owner_c },
        ],
      },
    ],
  )
    |> run
}

test owner_owners_reordered() fail {
  owner_with(
    [
      Script { script_hash: adapter },
      AtLeast {
        required: 2,
        scripts: [
          Signature { key_hash: owner_b },
          Signature { key_hash: owner_a },
          Signature { key_hash: owner_c },
        ],
      },
    ],
  )
    |> run
}

test owner_extra_script() fail {
  expect AnyOf { scripts } = owner()
  owner_with(list.concat(scripts, [Script { script_hash: other_script }])) |> run
}

test owner_before_clause() fail {
  // Before(t) is satisfied by any tx valid before t, signed by anyone.
  expect AnyOf { scripts } = owner()
  owner_with(list.concat(scripts, [Before { time: upper() + afx.day }])) |> run
}

// ---------------------------------------------------------------------------
// Where the result goes

test destination_other_address() fail {
  run(with_order(fn(d) { OrderDatum { ..d, destination: Fixed { address: wallet(stranger), datum: NoDatum } } }))
}

test destination_with_datum() fail {
  run(with_order(fn(d) { OrderDatum { ..d, destination: Fixed { address: canonical_address(vault), datum: InlineDatum(#"00") } } }))
}

test destination_self() fail {
  run(with_order(fn(d) { OrderDatum { ..d, destination: Self } }))
}

// ---------------------------------------------------------------------------
// The order's details

test details_deposit() fail {
  run(with_order(fn(d) { OrderDatum { ..d, details: Deposit { assets: ((#"", #"", offer), (token_policy, token_name, 1)) } } }))
}

test swap_zero_offer() fail {
  run(only(order_with(ada_value(0), swap_a_to_b(0, 0))))
}

test swap_asset_not_in_pool() fail {
  run(with_order(fn(d) { OrderDatum { ..d, details: Swap { offer: (#"", #"", offer), min_received: (token_policy, "OTHER", floor_a_to_b(offer)) } } }))
}

test swap_asset_not_in_pool_b_to_a() fail {
  // Offering TOKEN, asking for something other than the pool's ADA.
  let d =
    OrderDatum {
      ..swap_b_to_a(b_amount, floor_b_to_a(b_amount)),
      details: Swap {
        offer: (token_policy, token_name, b_amount),
        min_received: (token_policy, "OTHER", floor_b_to_a(b_amount)),
      },
    }
  run(only(order_with(token_value(b_amount), d)))
}

// ---------------------------------------------------------------------------
// Pool, protocol fee, extension

test pool_not_allowed() fail {
  run(unlisted(settings().pools))
}

test pool_ident_none() fail {
  run(with_order(fn(d) { OrderDatum { ..d, pool_ident: None } }))
}

test protocol_fee_negative() fail {
  run(with_order(fn(d) { OrderDatum { ..d, max_protocol_fee: -1 } }))
}

test protocol_fee_over_cap() fail {
  run(with_order(fn(d) { OrderDatum { ..d, max_protocol_fee: 2_000_001 } }))
}

test extension_missing() fail {
  run(with_order(fn(d) { OrderDatum { ..d, extension: Void } }))
}

test extension_other_agent() fail {
  let e: Data = st.OrderExtension { deadline: upper() + afx.hour, agent: stranger }
  run(with_order(fn(d) { OrderDatum { ..d, extension: e } }))
}

test deadline_already_past() fail {
  // Due at the tx's upper bound: expired as soon as it lands.
  run(with_order(fn(d) { OrderDatum { ..d, extension: extension(upper()) } }))
}

test deadline_past_ttl() fail {
  run(with_order(fn(d) { OrderDatum { ..d, extension: extension(upper() + afx.hour + 1) } }))
}

// ---------------------------------------------------------------------------
// The order's value

test value_third_token() fail {
  let v = order_value() |> assets.merge(assets.from_asset(token_policy, "JUNK", 1))
  run(only(order_with(v, order_datum())))
}

test value_short_offer() fail {
  run(only(order_with(token_value(b_amount - 1), swap_b_to_a(b_amount, floor_b_to_a(b_amount)))))
}

test value_short_fee() fail {
  run(only(order_with(assets.from_lovelace(offer + protocol_fee - 1), order_datum())))
}

// ---------------------------------------------------------------------------
// The pool reference

test fake_pool_wrong_script() fail {
  let i = pool_input(ident, pool_datum())
  let a = Address { payment_credential: ScriptCred(other_script), stake_credential: None }
  run(Case { ..case(), pools: [Input { ..i, output: Output { ..i.output, address: a } }] })
}

test fake_pool_wrong_nft() fail {
  // The right NFT name, minted under someone else's policy.
  let v =
    sfx.pool_value(ident)
      |> assets.merge(assets.negate(pool_nft(ident)))
      |> assets.merge(assets.from_asset(token_policy, bytearray.concat(pool_nft_prefix, ident), 1))
  run(Case { ..case(), pools: [pool_with_value(v)] })
}

test fake_pool_two_nfts() fail {
  run(Case { ..case(), pools: [pool_with_value(assets.merge(sfx.pool_value(ident), pool_nft(ident)))] })
}

test fake_pool_ident_mismatch() fail {
  // Holds the order pool's NFT, but its datum names another pool.
  run(Case { ..case(), pools: [pool_input(ident, pool_datum_for(listed_ident))] })
}

// ---------------------------------------------------------------------------
// The price floor

test floor_ok_exact() {
  // 10_000_150 lovelace buys exactly 19_800_100 TOKEN, so the 3% floor is
  // exactly 19_206_097: min * 10000 == fair * 9700.
  let amount = 10_000_150
  let minimum = 19_206_097
  and {
    takes(amount, reserve_a, reserve_b, bid_fee) == 19_800_100,
    minimum * 10000 == 19_800_100 * 9700,
    run(only(order_with(ada_value(amount), swap_a_to_b(amount, minimum)))),
  }
}

test floor_minus_one() {
  !run(with_minimum(floor_a_to_b(offer) - 1))
}

test floor_ignores_protocol_fees() {
  // A floor read from the pool's whole lovelace, protocol fees included.
  let naive = floor_of(takes(offer, reserve_a + protocol_fees, reserve_b, bid_fee))
  and {
    naive < floor_a_to_b(offer),
    !run(with_minimum(naive)),
  }
}

test floor_b_to_a_uses_ask_fee() {
  // A floor for TOKEN -> ADA computed with the bid fee.
  let naive = floor_of(takes(b_amount, reserve_b, reserve_a, bid_fee))
  and {
    naive < floor_b_to_a(b_amount),
    ask_fee != bid_fee,
    !run(only(order_with(token_value(b_amount), swap_b_to_a(b_amount, naive)))),
  }
}

// ---------------------------------------------------------------------------
// Mission pots: a reinvesting allowance's proceeds must come back to it.

test reinvest_order_passes() {
  run(sfx.reinvest_case())
}

test reinvest_order_with_no_datum_refused() fail {
  run(Case { ..sfx.reinvest_case(), orders: [order(order_datum())] })
}

test reinvest_pot_naming_another_allowance() fail {
  run(Case { ..sfx.reinvest_case(), orders: [order(OrderDatum { ..sfx.order_datum(), destination: sfx.pot_destination(#"0a0a") })] })
}

test not_reinvest_refuses_a_pot_datum() fail {
  // Reinvest off: today's rule, plain treasury.
  run(Case { ..case(), reinvest: False, orders: [order(sfx.reinvest_order(order_datum()))] })
}

test reinvest_datum_hash_refused() fail {
  // Sundae carries the whole datum, so the pot is inline here.
  let hashed = Fixed { address: config.canonical_address(vault), datum: DatumHash(#"aa") }
  run(Case { ..sfx.reinvest_case(), orders: [order(OrderDatum { ..sfx.order_datum(), destination: hashed })] })
}
