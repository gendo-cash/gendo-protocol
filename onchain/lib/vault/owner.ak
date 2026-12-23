//// Owner-authorised paths: one-shot init and `OwnerManage`.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use vault/allowance.{allowance_name, is_allowance_output}
use vault/config.{canonical_address, find_config, holds_config_nft}
use vault/owners.{is_valid_config, threshold_met}
use vault/types.{ConfigDatum, config_token_name}

/// A config output is well formed when it sits at the canonical address,
/// carries only ADA plus the config NFT, has no reference script, and holds
/// a valid inline `ConfigDatum`.
fn is_valid_config_output(output: Output, vault: ScriptHash) -> Bool {
  and {
    output.address == canonical_address(vault),
    assets.without_lovelace(output.value) == assets.from_asset(
      vault,
      config_token_name,
      1,
    ),
    output.reference_script == None,
    when output.datum is {
      InlineDatum(raw) ->
        if raw is cfg: ConfigDatum {
          is_valid_config(cfg)
        } else {
          False
        }
      _ -> False
    },
  }
}

/// `InitConfig`: one-shot mint of the config NFT. Ported from SundaeSwap
/// treasury-contracts `validators/oneshot.ak`, hardened to pin the token name,
/// the quantity and the destination output. The one-shot seed is the
/// forwarder's to check (`forwarder.mint`): it's the vault's parameter.
///
/// v3 (one-click): the same tx may also mint the vault's first allowances,
/// under the same rules as `ManageAllowances` (quantity 1, a name derived from
/// an input of this tx, alone at the canonical address with an inline datum),
/// signed by the new config's owner threshold.
pub fn init_config(vault: ScriptHash, tx: Transaction) {
  let minted = dict.to_pairs(assets.tokens(tx.mint, vault))
  expect list.has(minted, Pair(config_token_name, 1))
  let allowances =
    list.filter(minted, fn(Pair(name, _)) { name != config_token_name })
  expect [output] =
    list.filter(tx.outputs, fn(o) { holds_config_nft(o, vault) })
  if !is_valid_config_output(output, vault) {
    False
  } else if !starts_without_a_switch(output) {
    False
  } else if allowances == [] {
    True
  } else {
    // A valid config output has an inline ConfigDatum (checked just above).
    expect InlineDatum(raw) = output.datum
    expect cfg: ConfigDatum = raw
    and {
      threshold_met(cfg, tx.extra_signatories),
      list.all(
        allowances,
        fn(Pair(name, qty)) {
          and {
            qty == 1,
            list.any(
              tx.inputs,
              fn(i) { allowance_name(i.output_reference) == name },
            ),
            list.any(tx.outputs, fn(o) { is_allowance_output(o, vault, name) }),
          }
        },
      ),
    }
  }
}

/// `OwnerManage` on any vault UTxO. Requires the owner threshold and never
/// decodes an allowance datum, so a corrupted allowance can always be
/// reclaimed (edge U6). When the spent UTxO is the config itself, the
/// threshold of the *current* owners applies and the NFT must be re-locked
/// with a valid datum; the one exception is the emergency pause.
pub fn owner_manage(own_input: Input, vault: ScriptHash, tx: Transaction) {
  if holds_config_nft(own_input.output, vault) {
    expect InlineDatum(raw) = own_input.output.datum
    expect current: ConfigDatum = raw
    expect [next] =
      list.filter(tx.outputs, fn(o) { holds_config_nft(o, vault) })
    if threshold_met(current, tx.extra_signatories) {
      // Switching logics is the forwarder's alone (it waits out the delay).
      expect InlineDatum(raw_next) = next.datum
      and {
        is_valid_config_output(next, vault),
        if raw_next is n: ConfigDatum {
          n.logics == current.logics && n.pending == current.pending
        } else {
          False
        },
      }
    } else {
      emergency_pause(current, own_input.output, next, vault, tx)
    }
  } else {
    threshold_met(find_config(tx, vault), tx.extra_signatories)
  }
}

/// Any single current owner may pause an unpaused vault, and change nothing
/// else: the config output keeps its exact value and every other field.
/// Unpausing, and every other change, needs the threshold. The cost: one owner
/// can grief-pause; the threshold unpauses (and can rotate that owner out in
/// the same tx). Requiring an unpaused vault keeps a griefer from spending
/// the config again and again while the others try to unpause.
fn emergency_pause(
  current: ConfigDatum,
  before: Output,
  next: Output,
  vault: ScriptHash,
  tx: Transaction,
) -> Bool {
  and {
    !current.paused,
    list.any(current.owners, fn(k) { list.has(tx.extra_signatories, k) }),
    next.address == canonical_address(vault),
    next.value == before.value,
    next.reference_script == None,
    next.datum == InlineDatum(ConfigDatum { ..current, paused: True }),
  }
}

/// A new vault has no switch of logics waiting.
fn starts_without_a_switch(output: Output) -> Bool {
  expect InlineDatum(raw) = output.datum
  expect cfg: ConfigDatum = raw
  cfg.pending == None
}
