//// SundaeSwap V3 data types, vendored from two upstreams:
////   - SundaeSwap-finance/sundae-contracts at commit
////     be33466b7dbe0f8e6c0e0f46ff23737897f45835 (lib/types/order.ak,
////     lib/types/pool.ak, lib/shared.ak)
////   - KtorZ/aicone at commit a9ae9ef8b6bdb183ea020ea97f6b648f9343924e
////     (lib/sundae/multisig.ak, the MultisigScript type only)
////
//// The deployed contract's commit is unverified; be33466b is the latest public
//// main. Task 7's compat tests against the deployed compiled validators are
//// the binding check.
////
//// Constructor order and field order fix the on-chain encoding. Do not edit
//// the vendored section.
////
//// Adaptations (nothing else differs from upstream):
////   - All upstream docs comments dropped; type definitions are verbatim.
////   - `OrderDatum`, `PoolDatum`, `Order`, `Destination`, `StrategyAuthorization`,
////     `MultisigScript`, `Ident`, `AssetClass`, `SingletonValue` are merged into
////     this one module. Upstream they live in separate modules.
////   - Imports moved to stdlib v4 names (`aiken/crypto`, `cardano/address`,
////     `cardano/assets`, `cardano/transaction`); the types used are unchanged.
////   - Upstream `Signature`/`Script` constructors exist in both
////     `MultisigScript` and `StrategyAuthorization`; see the note on the latter.
////   - Not vendored: `satisfied`, redeemers (`OrderRedeemer`, `PoolRedeemer`,
////     `PoolMintRedeemer`, ...), `StrategyExecution`, `SignedStrategyExecution`.

use aiken/crypto.{ScriptHash, VerificationKey, VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Datum}

// ---------------------------------------------------------------------------
// Vendored (do not edit)

pub type MultisigScript {
  Signature { key_hash: ByteArray }
  AllOf { scripts: List<MultisigScript> }
  AnyOf { scripts: List<MultisigScript> }
  AtLeast { required: Int, scripts: List<MultisigScript> }
  Before { time: Int }
  After { time: Int }
  Script { script_hash: ByteArray }
}

pub type Ident =
  ByteArray

pub type AssetClass =
  (PolicyId, AssetName)

pub type SingletonValue =
  (PolicyId, AssetName, Int)

pub type OrderDatum {
  pool_ident: Option<Ident>,
  owner: MultisigScript,
  max_protocol_fee: Int,
  destination: Destination,
  details: Order,
  extension: Data,
}

pub type Destination {
  Fixed { address: Address, datum: Datum }
  Self
}

// ADAPTATION: upstream is
//   StrategyAuthorization { Signature { signer: VerificationKey }
//                         | Script { script: Hash<Blake2b_224, Script> } }
// (`ScriptHash` is stdlib v4's alias for that hash type.)
// Its constructors are named `Signature` and `Script`, which collide with
// `MultisigScript`'s in one module. Constructor names do not appear in the
// Data encoding (only index and fields), so they are renamed with a
// `Strategy` prefix; indexes (0, 1) and field types are unchanged.
pub type StrategyAuthorization {
  StrategySignature { signer: VerificationKey }
  StrategyScript { script: ScriptHash }
}

pub type Order {
  Strategy { auth: StrategyAuthorization }
  Swap { offer: SingletonValue, min_received: SingletonValue }
  Deposit { assets: (SingletonValue, SingletonValue) }
  Withdrawal { amount: SingletonValue }
  Donation { assets: (SingletonValue, SingletonValue) }
  Record { policy: (PolicyId, AssetName) }
}

pub type PoolDatum {
  identifier: Ident,
  assets: (AssetClass, AssetClass),
  circulating_lp: Int,
  bid_fees_per_10_thousand: Int,
  ask_fees_per_10_thousand: Int,
  fee_manager: Option<MultisigScript>,
  market_open: Int,
  protocol_fees: Int,
}

// ---------------------------------------------------------------------------
// Ours (not SundaeSwap's)

pub const max_pools: Int = 8

pub const max_orders: Int = 3

/// 20%: the most slippage owners may allow.
pub const max_slippage: Int = 2000

/// CIP-68 (222) prefix of a pool's NFT name; the rest is the pool ident.
pub const pool_nft_prefix: ByteArray = #"000de140"

/// The adapter's withdraw redeemer.
pub type SundaeRedeemer {
  Place
  Cancel
}

/// What the agent attaches to an order's `extension` field.
pub type OrderExtension {
  deadline: Int,
  agent: VerificationKeyHash,
}

/// Which pools the agent may trade in, as the owners chose.
pub type Pools {
  /// Only these, by pool ident.
  OnlyPools(List<Ident>)
  /// Any genuine SundaeSwap pool.
  AnyPool
}

/// The vault's rules for SundaeSwap (`AppConfig.settings`), set by the owners.
pub type SundaeSettings {
  pools: Pools,
  max_slippage_bps: Int,
  max_protocol_fee: Int,
  max_order_ttl_ms: Int,
}

/// The SundaeSwap deployment the adapter is compiled for.
pub type Deployment {
  pool_script: ScriptHash,
  pool_policy: PolicyId,
  order_script: ScriptHash,
}
