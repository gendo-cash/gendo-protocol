//// The SundaeSwap V3 adapter's check for placing orders. It runs once per
//// agent trade (a withdraw-zero next to the vault's AgentTrade) and
//// validates every order output against the vault's settings for SundaeSwap
//// and the live pool.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use apps/sundae/math
use apps/sundae/types.{
  AnyOf, AnyPool, AtLeast, Deployment, Fixed, Ident, MultisigScript, OnlyPools,
  OrderExtension, PoolDatum, Script, Signature, SundaeSettings,
  Swap, max_orders, max_pools, max_slippage, pool_nft_prefix,
} as st
use cardano/address.{Address, Script as ScriptCred}
use cardano/assets.{AssetName, Assets}
use cardano/transaction.{InlineDatum, Input, NoDatum, Output, Transaction}
use vault/config.{canonical_address, find_config}
use vault/types.{AllowanceDatum, PotDatum}

pub fn place(own: ScriptHash, dep: Deployment, tx: Transaction) -> Bool {
  // The allowance: the tx's only input, at a vault address, holding exactly
  // one allowance token of that vault.
  expect [input] = tx.inputs
  expect ScriptCred(vault) = input.output.address.payment_credential
  // (The config UTxO holds one vault token too, but its datum never decodes
  // as an allowance: configs are validated whenever they're written.)
  expect [Pair(token, 1)] =
    dict.to_pairs(assets.tokens(input.output.value, vault))
  expect InlineDatum(raw) = input.output.datum
  expect allowance: AllowanceDatum = raw
  // The vault's rules for this adapter, granted to this agent.
  let cfg = find_config(tx, vault)
  expect Some(app) = list.find(cfg.apps, fn(a) { a.adapter == own })
  expect list.has(allowance.apps, app.name)
  expect app.order_script == dep.order_script
  expect s: SundaeSettings = app.settings
  expect valid_settings(s)
  expect Finite(upper) = tx.validity_range.upper_bound.bound_type
  let ctx =
    Ctx {
      owner: expected_owner_data(own, cfg.owners, cfg.threshold),
      home: home_destination(vault, token, allowance.reinvest),
      agent: allowance.agent,
      s,
      dep,
      upper,
      refs: tx.reference_inputs,
    }
  let order_address =
    Address {
      payment_credential: ScriptCred(dep.order_script),
      stake_credential: None,
    }
  let orders =
    list.filter(
      tx.outputs,
      fn(o) { o.address.payment_credential == ScriptCred(dep.order_script) },
    )
  let n = list.length(orders)
  expect n >= 1 && n <= max_orders
  list.all(orders, fn(o) { o.address == order_address && valid_order(o, ctx) })
}

/// The order's owner: the adapter (normal cancels), or the vault's owners
/// with their own keys, at the vault's threshold, in the config's order.
pub fn expected_owner(
  own: ScriptHash,
  owners: List<VerificationKeyHash>,
  threshold: Int,
) -> MultisigScript {
  AnyOf {
    scripts: [
      Script { script_hash: own },
      AtLeast {
        required: threshold,
        scripts: list.map(owners, fn(k) { Signature { key_hash: k } }),
      },
    ],
  }
}

/// `expected_owner`, built once per tx as raw data: each order's owner is
/// compared to it as data, never decoded (it equals the expected rule, so
/// it is well formed).
fn expected_owner_data(
  own: ScriptHash,
  owners: List<VerificationKeyHash>,
  threshold: Int,
) -> Data {
  let o: Data = expected_owner(own, owners, threshold)
  o
}

/// `OrderDatum` with the owner left undecoded; the same encoding.
type PlacedOrder {
  pool_ident: Option<Ident>,
  owner: Data,
  max_protocol_fee: Int,
  destination: Data,
  details: st.Order,
  extension: Data,
}

/// The destination every order must name, as raw data (compared, never
/// decoded): the vault's address, with no datum, or the allowance's pot when
/// it reinvests.
fn home_destination(vault: ScriptHash, token: AssetName, reinvest: Bool) -> Data {
  let datum =
    if reinvest {
      let pot: Data = PotDatum { allowance: token }
      InlineDatum(pot)
    } else {
      NoDatum
    }
  let d: Data = Fixed { address: canonical_address(vault), datum }
  d
}

type Ctx {
  owner: Data,
  home: Data,
  agent: VerificationKeyHash,
  s: SundaeSettings,
  dep: Deployment,
  upper: Int,
  refs: List<Input>,
}

/// The two bounds owners can't set past: the pool list's length (it bounds
/// the cost of every check) and the slippage (past 100% the floor would be
/// no floor). Zero or negative values elsewhere only make every order fail
/// the per-order checks below.
fn valid_settings(s: SundaeSettings) -> Bool {
  and {
    when s.pools is {
      OnlyPools(ids) -> list.length(ids) <= max_pools
      AnyPool -> True
    },
    s.max_slippage_bps <= max_slippage,
  }
}

/// Whether the owners allow this pool. Either way, `genuine_pool` below
/// requires it to be a real SundaeSwap pool.
fn allowed(pools: st.Pools, ident: Ident) -> Bool {
  when pools is {
    OnlyPools(ids) -> list.has(ids, ident)
    AnyPool -> True
  }
}

fn valid_order(o: Output, ctx: Ctx) -> Bool {
  let s = ctx.s
  expect o.reference_script == None
  expect InlineDatum(raw) = o.datum
  expect od: PlacedOrder = raw
  // Only this adapter or the vault's owners can cancel it, and the result
  // comes back to the vault: as treasury, or as this allowance's pot.
  expect od.owner == ctx.owner
  expect od.destination == ctx.home
  // A plain swap of a stated amount.
  expect Swap { offer, min_received } = od.details
  let (offer_policy, offer_name, amount) = offer
  let (take_policy, take_name, minimum) = min_received
  expect amount > 0
  // An allowed pool and a bounded protocol fee.
  expect Some(ident) = od.pool_ident
  expect allowed(s.pools, ident)
  expect od.max_protocol_fee >= 0
  expect od.max_protocol_fee <= s.max_protocol_fee
  // Who placed it, and how long it may wait.
  expect ext: OrderExtension = od.extension
  expect ext.agent == ctx.agent
  // Not already past when placed (anyone may cancel an expired order).
  expect ext.deadline > ctx.upper
  expect ext.deadline <= ctx.upper + s.max_order_ttl_ms
  // The two assets are the pool's pair, in either direction.
  let (pool, pool_value) = genuine_pool(ctx.refs, ctx.dep, ident)
  let (asset_a, asset_b) = pool.assets
  let give = (offer_policy, offer_name)
  let take = (take_policy, take_name)
  expect (give, take) == (asset_a, asset_b) || (give, take) == (asset_b, asset_a)
  // Only lovelace and the offer asset ride along: at least the offer, and
  // the most protocol fee the order allows.
  let offers_ada = give == (#"", #"")
  let held = assets.quantity_of(o.value, offer_policy, offer_name)
  expect
    assets.without_lovelace(o.value) == assets.without_lovelace(
      assets.from_asset(offer_policy, offer_name, held),
    )
  expect held >= amount
  expect
    assets.lovelace_of(o.value) >= od.max_protocol_fee + if offers_ada {
      amount
    } else {
      0
    }
  // The price floor: no worse than the pool's current price minus the
  // owners' slippage. Reserves as SundaeSwap's process.ak reads them: an
  // ADA asset A excludes the protocol fees the pool UTxO holds.
  let reserve_a =
    assets.quantity_of(pool_value, asset_a.1st, asset_a.2nd) - if asset_a.1st == #"" {
      pool.protocol_fees
    } else {
      0
    }
  let reserve_b = assets.quantity_of(pool_value, asset_b.1st, asset_b.2nd)
  let (give_reserve, take_reserve, fee) =
    if give == asset_a {
      (reserve_a, reserve_b, pool.bid_fees_per_10_thousand)
    } else {
      (reserve_b, reserve_a, pool.ask_fees_per_10_thousand)
    }
  let fair = math.swap_takes(amount, give_reserve, take_reserve, fee)
  minimum * 10000 >= fair * ( 10000 - s.max_slippage_bps )
}

/// The order's pool: a reference input at SundaeSwap's pool script holding
/// exactly one pool NFT `000de140 ++ ident` (only the pool policy mints it),
/// whose datum names that same pool.
fn genuine_pool(
  refs: List<Input>,
  dep: Deployment,
  ident: Ident,
) -> (PoolDatum, Assets) {
  let nft = bytearray.concat(pool_nft_prefix, ident)
  expect Some(found) =
    list.find_map(
      refs,
      fn(i) {
        if and {
          i.output.address.payment_credential == ScriptCred(dep.pool_script),
          assets.quantity_of(i.output.value, dep.pool_policy, nft) == 1,
        } {
          expect InlineDatum(raw) = i.output.datum
          expect p: PoolDatum = raw
          if p.identifier == ident {
            Some((p, i.output.value))
          } else {
            None
          }
        } else {
          None
        }
      },
    )
  found
}
