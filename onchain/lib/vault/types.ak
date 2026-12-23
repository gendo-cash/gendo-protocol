use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}

/// Upper bounds on every list the validator walks. They keep the worst-case
/// execution budget of every path far below the per-tx limit (edge D3).
pub const max_owners: Int = 10

pub const max_destinations: Int = 10

pub const max_assets: Int = 5

pub const max_apps: Int = 4

/// The most held payments one tx may release: it keeps a full batch well
/// under the per-tx execution limit.
pub const max_releases: Int = 8

/// The most logic scripts a vault may name: one per group of paths.
pub const max_logics: Int = 4

/// The most a held payment may carry for its own release (lovelace): it all
/// goes to the network fee, so this bounds what an agent can burn per payment.
pub const max_release_fee: Int = 1_000_000

/// Token name of the vault's one-shot config NFT. Allowance token names are
/// 28-byte hashes, so they can never collide with it.
pub const config_token_name: ByteArray = "config"

/// The owner set and global switches. Lives in the single UTxO holding the
/// config NFT at the vault's canonical address, and is read as a reference
/// input by every non-config path.
///
/// Its first four fields are a frozen prefix: the forwarder and the guard,
/// which can never change, read them as raw data, so later logics may add
/// fields after them but never move or retype them.
pub type ConfigDatum {
  /// The logic scripts that judge this vault's txs, each for its own paths.
  logics: List<ScriptHash>,
  /// A switch to other logics, which anyone may put into effect from `after`.
  /// Only the guard's owner override sets it; any one owner may cancel it
  /// before then.
  pending: Option<Pending>,
  owners: List<VerificationKeyHash>,
  threshold: Int,
  paused: Bool,
  /// Upper bound on a tx validity interval for any agent path. Limits how
  /// long a signed-but-unsubmitted tx stays valid (edge O3).
  max_tx_validity_ms: Int,
  /// The DeFi apps this vault has enabled, each with its own rules.
  apps: List<AppConfig>,
  /// How long an agent's payment to an untrusted payee waits before anyone
  /// may release it, measured from its tx's upper validity bound. Any one
  /// owner may cancel it until then. 0 means no hold.
  hold_ms: Int,
}

/// Logics proposed by the owners, effective from `after` (POSIX ms).
pub type Pending {
  logics: List<ScriptHash>,
  after: Int,
}

/// A payment waiting out the hold. A plain UTxO at the vault's canonical
/// address with no vault token: `Release` pays it to `payee` once
/// `release_after` has passed; `Cancel` returns it to the vault. The agent
/// path that creates one checks every field; a forged one only ever holds
/// its forger's own money.
pub type HeldDatum {
  /// Key address (any stake part) the payment goes to.
  payee: Address,
  /// POSIX ms: the earliest lower validity bound of a releasing tx.
  release_after: Int,
  agent: VerificationKeyHash,
  /// Token name of the allowance the payment came from.
  allowance: AssetName,
  intent_hash: ByteArray,
  /// Lovelace the held value carries to pay for its own release: the payee
  /// gets the value less this, and the release's tx fee is at least this.
  release_fee: Int,
}

/// One DeFi app a vault has enabled. `settings` is app-specific and decoded
/// only by that app's adapter; the core never reads it.
pub type AppConfig {
  /// Catalogue id, e.g. "minswap". Unique within `ConfigDatum.apps`.
  name: ByteArray,
  /// The adapter whose withdraw-zero must be in every trade using this app.
  adapter: ScriptHash,
  /// The protocol script orders are paid to, at its enterprise address.
  order_script: ScriptHash,
  settings: Data,
}

/// Per-asset limits. Lovelace is (#"", #"").
pub type AssetCap {
  policy: PolicyId,
  name: AssetName,
  window_cap: Int,
  tx_cap: Int,
}

/// State of one agent's allowance. Lives next to exactly one allowance
/// token at the vault's canonical address.
pub type AllowanceDatum {
  agent: VerificationKeyHash,
  /// Exact full addresses (payment and stake part).
  destinations: List<Address>,
  caps: List<AssetCap>,
  /// Amount spent in the current window, parallel to `caps`.
  spent: List<Int>,
  window_start: Int,
  period_ms: Int,
  expires_at: Int,
  max_fee: Int,
  /// Names of apps in `ConfigDatum.apps` this agent may trade with. A name
  /// the config lacks grants nothing.
  apps: List<ByteArray>,
  /// Owner setting: what its swaps earn comes back as pots this allowance
  /// can absorb. False: proceeds go to the treasury, as they always have.
  reinvest: Bool,
}

/// Proceeds waiting to return to an allowance: a plain UTxO at the vault's
/// canonical address with no vault token, written by an order's receiver.
/// `Absorb` merges it into the allowance named here. Anyone can forge one:
/// it's a donation, and it holds its forger's own money.
pub type PotDatum {
  allowance: AssetName,
}

pub type SpendRedeemer {
  /// Agent alone, within limits.
  AgentSpend { intent_hash: ByteArray }
  /// Agent plus owner threshold in the same tx, beyond limits.
  CoSignedSpend { intent_hash: ByteArray }
  /// Owner threshold alone: treasury moves, config updates, allowance
  /// edits and reclaims. Never decodes an allowance datum.
  OwnerManage
  /// Agent alone, within limits, placing orders through one app that is
  /// enabled on the vault and granted to it; that app's adapter checks the
  /// orders. Appended last: constructor indices must not move.
  AgentTrade { intent_hash: ByteArray }
  /// Anyone, after the hold: pays a held payment to its payee.
  Release
  /// Any one owner, before the release: returns a held payment to the vault.
  Cancel
  /// Anyone: merges pots into the allowance they name. Only adds value.
  Absorb
  /// The guard's path, no logic: the owners' threshold moves any of the
  /// vault's UTxOs, and may propose new logics (they wait out the delay).
  OwnerOverride
  /// The guard's path: any one owner cancels a proposed switch of logics
  /// before it's due.
  CancelUpgrade
  /// The guard's path: anyone puts a due switch of logics into effect.
  ActivateUpgrade
}

pub type MintRedeemer {
  InitConfig
  ManageAllowances
}

/// The shared logic's withdraw redeemer: the one vault whose rules it runs.
/// Each vault's forwarder checks that this names it, as data, exactly.
pub type LogicRedeemer {
  vault: ScriptHash,
}
