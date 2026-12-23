//// The per-vault forwarder's rules. A vault's own script never changes and
//// rides in every tx of the vault, so it holds no rule but these:
////
//// - one of the logics its config names, or the guard, runs once per tx as a
////   withdraw-zero naming this vault. Each of them judges every redeemer of
////   the vault in the tx and refuses paths that aren't its own: the logics
////   take the vault's everyday paths, the guard (frozen, like this script)
////   takes the owners' override and switching logics;
//// - the one-shot seed.
////
//// It reads only the config's first field (the logics), as raw data, so it
//// keeps working whatever fields later logics add.

use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/option
use cardano/address.{Script}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction, Withdraw}
use vault/config.{canonical_address, holds_config_nft}
use vault/types.{InitConfig, LogicRedeemer, ManageAllowances, MintRedeemer}

pub fn fields(d: Data) -> List<Data> {
  builtin.snd_pair(builtin.un_constr_data(d))
}

pub fn inline(output: Output) -> Data {
  expect InlineDatum(d) = output.datum
  d
}

pub fn is_config(input: Input, vault: ScriptHash) -> Bool {
  and {
    holds_config_nft(input.output, vault),
    input.output.address == canonical_address(vault),
  }
}

/// The vault's config UTxO: a reference input, or an input when this tx
/// spends it (then the pre-spend config governs).
pub fn config_input(tx: Transaction, vault: ScriptHash) -> Input {
  expect Some(input) =
    list.find(tx.reference_inputs, fn(i) { is_config(i, vault) })
      |> option.or_try(fn() { list.find(tx.inputs, fn(i) { is_config(i, vault) }) })
  input
}

/// The tx withdraws zero from one of `scripts`, under a redeemer naming this
/// vault.
pub fn runs_logic(vault: ScriptHash, scripts: List<ScriptHash>, tx: Transaction) -> Bool {
  let named: Data = LogicRedeemer { vault }
  list.any(
    scripts,
    fn(h) {
      and {
        pairs.get_first(tx.withdrawals, Script(h)) == Some(0),
        pairs.get_first(tx.redeemers, Withdraw(Script(h))) == Some(named),
      }
    },
  )
}

/// The config's logics (its first field) and the guard.
fn judges(config: Data, guard: ScriptHash) -> List<ScriptHash> {
  expect [logics, ..] = fields(config)
  [guard, ..list.map(builtin.un_list_data(logics), builtin.un_b_data)]
}

/// A spend of any of the vault's UTxOs.
pub fn spend(vault: ScriptHash, guard: ScriptHash, tx: Transaction) -> Bool {
  runs_logic(vault, judges(inline(config_input(tx, vault).output), guard), tx)
}

/// A mint under the vault's policy. `InitConfig` spends the seed, so the
/// config NFT is minted once, ever, and is judged by the logics the new
/// config names.
pub fn mint(seed: OutputReference, guard: ScriptHash, redeemer: MintRedeemer, vault: ScriptHash, tx: Transaction) -> Bool {
  when redeemer is {
    InitConfig -> {
      expect [config] = list.filter(tx.outputs, fn(o) { holds_config_nft(o, vault) })
      and {
        list.any(tx.inputs, fn(i) { i.output_reference == seed }),
        runs_logic(vault, judges(inline(config), guard), tx),
      }
    }
    ManageAllowances -> spend(vault, guard, tx)
  }
}
