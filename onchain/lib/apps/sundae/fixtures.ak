//// Test-only: a valid SundaeSwap V3 placement as the SDK would build it. Each
//// adversarial test changes one aspect of it.
////
//// The pool is chosen so that the two easy mistakes in the price floor give
//// a visibly different answer (see `floor_*` in place.test.ak):
////   - its lovelace holds `protocol_fees` on top of the ADA reserve, so a
////     floor that forgets to subtract them reads a bigger ADA reserve;
////   - its bid fee (A -> B) and ask fee (B -> A) differ, so a floor that
////     uses the wrong one for the direction reads a different fee.

use aiken/collection/list
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use aiken/primitive/bytearray
use apps/sundae/types.{
  AnyOf, AtLeast, Deployment, Fixed, Ident, MultisigScript, OnlyPools,
  OrderDatum, OrderExtension, PoolDatum, Script, Signature, SundaeSettings,
  Swap, pool_nft_prefix,
} as st
use cardano/address.{
  Address, Credential, Inline, Script as ScriptCred, VerificationKey,
}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, Transaction, placeholder,
}
use vault/allowance_fixtures as afx
use vault/config.{canonical_address}
use vault/fixtures.{
  agent_key, cfg_2_of_3, config_input, out_ref, output, owner_a, owner_b,
  owner_c, plain_output, stranger, vault, wallet,
}
use vault/types.{AllowanceDatum, AppConfig, ConfigDatum, PotDatum}

pub const app_name: ByteArray = "sundae"

pub const adapter: ByteArray =
  #"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"

/// On V3 the pool policy equals the pool script; they differ here so a check
/// that confuses the two fails a test.
pub const pool_script: ByteArray =
  #"5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b"

pub const pool_policy: ByteArray =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

pub const order_script: ByteArray =
  #"5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d"

pub const token_policy: ByteArray =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

pub const token_name: ByteArray = "TOKEN"

/// The order's pool (ADA / TOKEN), listed in the default settings.
pub const ident: Ident = #"1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d"

/// Listed in the default settings; no pool in the default tx.
pub const listed_ident: Ident =
  #"1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"

/// A genuine pool the default settings don't list.
pub const unlisted_ident: Ident =
  #"1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f"

/// A genuine OTHER / TOKEN pool (no ADA side).
pub const pair_ident: Ident =
  #"2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f"

/// ADA reserve (net of protocol fees).
pub const reserve_a: Int = 1_000_000_000_000

/// TOKEN reserve.
pub const reserve_b: Int = 2_000_000_000_000

/// Lovelace the pool UTxO holds on top of its ADA reserve.
pub const protocol_fees: Int = 10_000_000_000

/// A -> B (offering ADA): 1%.
pub const bid_fee: Int = 100

/// B -> A (offering TOKEN): 0.3%.
pub const ask_fee: Int = 30

pub const offer: Int = 10_000_000

pub const protocol_fee: Int = 1_500_000

/// Lovelace an order carries besides its offer and protocol fee.
pub const deposit: Int = 2_000_000

pub fn dep() -> Deployment {
  Deployment { pool_script, pool_policy, order_script }
}

pub fn settings() -> SundaeSettings {
  SundaeSettings {
    pools: OnlyPools([listed_ident, ident]),
    max_slippage_bps: 300,
    max_protocol_fee: 2_000_000,
    max_order_ttl_ms: afx.hour,
  }
}

pub fn app(s: Data) -> AppConfig {
  AppConfig { name: app_name, adapter, order_script, settings: s }
}

pub fn upper() -> Int {
  afx.t0 + afx.hour + 10 * 60_000
}

/// SundaeSwap's swap formula, the same expression as math.ak, so it checks
/// nothing about the formula itself: the hard-coded vectors in math.ak and
/// `floor_ok_exact` are the independent check.
pub fn takes(give: Int, give_reserve: Int, take_reserve: Int, fee: Int) -> Int {
  take_reserve * ( 10000 - fee ) * give / (
    give_reserve * 10000 + give * ( 10000 - fee )
  )
}

/// The smallest minimum the floor accepts at 3% (ceiling division).
pub fn floor_of(fair: Int) -> Int {
  ( fair * 9700 + 9999 ) / 10000
}

pub fn floor_a_to_b(amount: Int) -> Int {
  floor_of(takes(amount, reserve_a, reserve_b, bid_fee))
}

pub fn floor_b_to_a(amount: Int) -> Int {
  floor_of(takes(amount, reserve_b, reserve_a, ask_fee))
}

/// What the order's owner must be: the adapter, or the vault's owners.
pub fn owner() -> MultisigScript {
  AnyOf {
    scripts: [
      Script { script_hash: adapter },
      AtLeast {
        required: 2,
        scripts: [
          Signature { key_hash: owner_a },
          Signature { key_hash: owner_b },
          Signature { key_hash: owner_c },
        ],
      },
    ],
  }
}

pub fn extension(deadline: Int) -> Data {
  let e: Data = OrderExtension { deadline, agent: agent_key }
  e
}

/// Offer `amount` lovelace for TOKEN, with this minimum.
pub fn swap_a_to_b(amount: Int, minimum: Int) -> OrderDatum {
  OrderDatum {
    pool_ident: Some(ident),
    owner: owner(),
    max_protocol_fee: protocol_fee,
    destination: Fixed { address: canonical_address(vault), datum: NoDatum },
    details: Swap {
      offer: (#"", #"", amount),
      min_received: (token_policy, token_name, minimum),
    },
    extension: extension(deadline()),
  }
}

/// Offer `amount` TOKEN for lovelace, with this minimum.
pub fn swap_b_to_a(amount: Int, minimum: Int) -> OrderDatum {
  OrderDatum {
    ..swap_a_to_b(amount, minimum),
    details: Swap {
      offer: (token_policy, token_name, amount),
      min_received: (#"", #"", minimum),
    },
  }
}

pub fn order_datum() -> OrderDatum {
  swap_a_to_b(offer, floor_a_to_b(offer))
}

pub fn order_address() -> Address {
  Address { payment_credential: ScriptCred(order_script), stake_credential: None }
}

pub fn order_value() -> assets.Assets {
  assets.from_lovelace(offer + protocol_fee + deposit)
}

pub fn order(d: OrderDatum) -> Output {
  output(order_address(), order_value(), d)
}

/// An order output with an explicit value.
pub fn order_with(value: assets.Assets, d: OrderDatum) -> Output {
  output(order_address(), value, d)
}

/// The lovelace an ADA offer of `amount` carries.
pub fn ada_value(amount: Int) -> assets.Assets {
  assets.from_lovelace(amount + protocol_fee + deposit)
}

/// The value a TOKEN offer of `amount` carries.
pub fn token_value(amount: Int) -> assets.Assets {
  assets.from_lovelace(protocol_fee + deposit)
    |> assets.merge(assets.from_asset(token_policy, token_name, amount))
}

pub fn pool_datum_for(i: Ident) -> PoolDatum {
  PoolDatum {
    identifier: i,
    assets: ((#"", #""), (token_policy, token_name)),
    circulating_lp: 1_000_000_000,
    bid_fees_per_10_thousand: bid_fee,
    ask_fees_per_10_thousand: ask_fee,
    fee_manager: None,
    market_open: 0,
    protocol_fees,
  }
}

pub fn pool_datum() -> PoolDatum {
  pool_datum_for(ident)
}

pub fn pool_address() -> Address {
  Address {
    payment_credential: ScriptCred(pool_script),
    stake_credential: Some(Inline(VerificationKey(afx.stake_y))),
  }
}

pub fn pool_nft(i: Ident) -> assets.Assets {
  assets.from_asset(pool_policy, bytearray.concat(pool_nft_prefix, i), 1)
}

/// The ADA / TOKEN pool's value: its reserves, the protocol fees it holds,
/// and the NFT of `nft_ident`.
pub fn pool_value(nft_ident: Ident) -> assets.Assets {
  assets.from_lovelace(reserve_a + protocol_fees)
    |> assets.merge(assets.from_asset(token_policy, token_name, reserve_b))
    |> assets.merge(pool_nft(nft_ident))
}

/// An ADA / TOKEN pool holding the NFT of `nft_ident`, with datum `d`.
pub fn pool_input(nft_ident: Ident, d: PoolDatum) -> Input {
  Input {
    output_reference: out_ref(500),
    output: output(pool_address(), pool_value(nft_ident), d),
  }
}

pub type Case {
  settings: Data,
  /// Apps granted in the allowance datum.
  granted: List<ByteArray>,
  /// Apps enabled in the config.
  apps: List<AppConfig>,
  orders: List<Output>,
  pools: List<Input>,
  /// Extra inputs besides the allowance.
  extra_inputs: List<Input>,
  upper: Int,
  /// The allowance's owner setting.
  reinvest: Bool,
}

pub fn case() -> Case {
  let s: Data = settings()
  Case {
    settings: s,
    granted: [app_name],
    apps: [app(s)],
    orders: [order(order_datum())],
    pools: [pool_input(ident, pool_datum())],
    extra_inputs: [],
    upper: upper(),
    reinvest: False,
  }
}

pub fn with_order(f: fn(OrderDatum) -> OrderDatum) -> Case {
  Case { ..case(), orders: [order(f(order_datum()))] }
}

pub fn with_settings(s: SundaeSettings) -> Case {
  let d: Data = s
  Case { ..case(), settings: d, apps: [app(d)] }
}

pub fn allowance_input_of(granted: List<ByteArray>, reinvest: Bool) -> Input {
  let d = AllowanceDatum { ..afx.base_datum(), apps: granted, reinvest }
  afx.allowance_input(
    afx.Scenario { ..afx.default(), input_datum: d, typed: Some(d) },
  )
}

pub fn allowance_input(granted: List<ByteArray>) -> Input {
  allowance_input_of(granted, False)
}

/// Where a reinvesting allowance's orders must pay: its pot, inline.
pub fn pot_destination(token: ByteArray) -> st.Destination {
  let d: Data = PotDatum { allowance: token }
  Fixed { address: canonical_address(vault), datum: InlineDatum(d) }
}

pub fn reinvest_order(d: OrderDatum) -> OrderDatum {
  OrderDatum { ..d, destination: pot_destination(afx.token()) }
}

pub fn reinvest_case() -> Case {
  Case { ..case(), reinvest: True, orders: [order(reinvest_order(order_datum()))] }
}

pub fn build(c: Case) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: list.concat(c.extra_inputs, [allowance_input_of(c.granted, c.reinvest)]),
    reference_inputs: [
      config_input(ConfigDatum { ..cfg_2_of_3(), apps: c.apps }),
      ..c.pools
    ],
    outputs: c.orders,
    withdrawals: [Pair(ScriptCred(adapter), 0)],
    validity_range: Interval {
      lower_bound: IntervalBound {
        bound_type: Finite(afx.t0 + afx.hour),
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: Finite(c.upper),
        is_inclusive: False,
      },
    },
    extra_signatories: [agent_key],
    fee: 300_000,
  }
}

// ---------------------------------------------------------------------------
// Cancels: a valid cancel as anyone may build it once an order expired.

/// The default order's deadline (`order_datum().extension`).
pub fn deadline() -> Int {
  upper() + afx.hour
}

/// An order input at the order script.
pub fn order_input(n: Int, value: assets.Assets, d: OrderDatum) -> Input {
  Input { output_reference: out_ref(100 + n), output: order_with(value, d) }
}

/// The default order, as an input.
pub fn our_order() -> Input {
  order_input(0, order_value(), order_datum())
}

/// A refund to the vault: plain treasury, no datum.
pub fn refund(value: assets.Assets) -> Output {
  plain_output(canonical_address(vault), value)
}

pub type CancelCase {
  /// Inputs at the order script.
  orders: List<Input>,
  /// Outputs besides the canceller's change.
  outputs: List<Output>,
  /// The tx's lower bound; None = unbounded.
  lower: Option<Int>,
  signers: List<ByteArray>,
  withdrawals: Pairs<Credential, Int>,
}

/// A stranger cancels the default order an hour after its deadline, paying
/// the fee from their own wallet; the order's whole value goes back to the
/// vault.
pub fn cancel_case() -> CancelCase {
  CancelCase {
    orders: [our_order()],
    outputs: [refund(order_value())],
    lower: Some(deadline() + afx.hour),
    signers: [stranger],
    withdrawals: [Pair(ScriptCred(adapter), 0)],
  }
}

pub fn build_cancel(c: CancelCase) -> Transaction {
  let lower =
    when c.lower is {
      Some(t) -> IntervalBound { bound_type: Finite(t), is_inclusive: True }
      None -> IntervalBound { bound_type: NegativeInfinity, is_inclusive: True }
    }
  // The canceller pays the fee from their own wallet.
  let fee_input =
    Input {
      output_reference: out_ref(700),
      output: plain_output(wallet(stranger), assets.from_lovelace(5_000_000)),
    }
  Transaction {
    ..placeholder,
    inputs: [fee_input, ..c.orders],
    outputs: list.concat(
      c.outputs,
      [plain_output(wallet(stranger), assets.from_lovelace(4_700_000))],
    ),
    withdrawals: c.withdrawals,
    validity_range: Interval {
      lower_bound: lower,
      upper_bound: IntervalBound {
        bound_type: PositiveInfinity,
        is_inclusive: False,
      },
    },
    extra_signatories: c.signers,
    fee: 300_000,
  }
}
