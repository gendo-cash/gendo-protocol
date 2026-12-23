//// The guard: one frozen script per network, never replaced, that every
//// vault's forwarder accepts next to its logics. It judges only the paths no
//// logic may take, so a broken or malicious logic can neither lock the owners
//// out nor switch itself in early:
////
//// - `OwnerOverride`: the owners' threshold moves any of the vault's UTxOs.
////   When it rewrites the config, the logics stay as they are; a switch to
////   new ones may only be proposed to take effect `delay` ms after the tx.
//// - `CancelUpgrade`: any one owner drops a proposed switch before it's due.
//// - `ActivateUpgrade`: anyone puts a due switch into effect.
////
//// It refuses every other path (and any mint), as each logic refuses these.
//// It reads the config's frozen prefix (logics, pending, owners, threshold)
//// as raw data, so later logics can add config fields freely.

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Script}
use cardano/transaction.{Input, Mint, Output, Spend, Transaction, find_input}
use vault/config.{canonical_address, holds_config_nft}
use vault/forwarder.{config_input, fields, inline, is_config}
use vault/types.{ActivateUpgrade, CancelUpgrade, OwnerOverride, Pending, SpendRedeemer}

pub fn run(vault: ScriptHash, delay: Int, tx: Transaction) -> Bool {
  list.all(
    tx.redeemers,
    fn(Pair(purpose, raw)) {
      when purpose is {
        Spend(ref) -> {
          expect Some(input) = find_input(tx.inputs, ref)
          if input.output.address.payment_credential == Script(vault) {
            expect redeemer: SpendRedeemer = raw
            // Looked up only for a vault's input: a tx touching no vault (a
            // sweep of the guard's reward account) has no config to find.
            let cfg_input = config_input(tx, vault)
            let cfg = fields(inline(cfg_input.output))
            let is_cfg = is_config(input, vault)
            when redeemer is {
              OwnerOverride -> owner_override(vault, delay, is_cfg, cfg_input, cfg, tx)
              CancelUpgrade -> is_cfg && cancel_upgrade(vault, cfg_input, cfg, tx)
              ActivateUpgrade -> is_cfg && activate_upgrade(vault, cfg_input, cfg, tx)
              _ -> False
            }
          } else {
            // Another script's input: not this vault's to judge.
            True
          }
        }
        // No mint of the vault's policy, and no other path, through the guard.
        _ -> purpose != Mint(vault)
      }
    },
  )
}

fn upper(tx: Transaction) -> Int {
  expect Finite(u) = tx.validity_range.upper_bound.bound_type
  u
}

fn lower(tx: Transaction) -> Int {
  expect Finite(l) = tx.validity_range.lower_bound.bound_type
  l
}

/// How many of the config's owners signed.
fn signed(cfg: List<Data>, tx: Transaction) -> Int {
  expect [_, _, owners, ..] = cfg
  list.count(builtin.un_list_data(owners), fn(k) { list.has(tx.extra_signatories, builtin.un_b_data(k)) })
}

/// The config output a spend of the config writes back.
fn next_config(vault: ScriptHash, tx: Transaction) -> Output {
  expect [next] = list.filter(tx.outputs, fn(o) { holds_config_nft(o, vault) })
  next
}

/// The switch a pending field holds: Some([logics, after]) or None.
fn switch(pending: Data) -> Option<List<Data>> {
  let Pair(tag, f) = builtin.un_constr_data(pending)
  if tag == 0 {
    expect [p] = f
    Some(fields(p))
  } else {
    None
  }
}

fn no_switch() -> Data {
  let none: Option<Pending> = None
  let d: Data = none
  d
}

/// The config goes back where it was, with its value, no reference script,
/// and exactly `datum`.
fn writes_back(vault: ScriptHash, cfg_input: Input, datum: Data, tx: Transaction) -> Bool {
  let next = next_config(vault, tx)
  and {
    next.address == cfg_input.output.address,
    next.value == cfg_input.output.value,
    next.reference_script == None,
    inline(next) == datum,
  }
}

/// The owners' threshold (owners are distinct: every logic checks that when
/// it writes a config). Spending the config, it goes back to the canonical
/// address keeping its logics, with no switch, the same one, or a new one at
/// least `delay` after the tx's upper bound.
fn owner_override(vault: ScriptHash, delay: Int, is_cfg: Bool, cfg_input: Input, cfg: List<Data>, tx: Transaction) -> Bool {
  expect [logics, pending, _, threshold, ..] = cfg
  and {
    signed(cfg, tx) >= builtin.un_i_data(threshold),
    !is_cfg || {
      let next = next_config(vault, tx)
      expect [next_logics, proposed, ..] = fields(inline(next))
      and {
        next.address == canonical_address(vault),
        next.reference_script == None,
        next_logics == logics,
        proposed == pending || when switch(proposed) is {
          None -> True
          Some(s) -> {
            expect [to, after] = s
            and {
              builtin.un_list_data(to) != [],
              builtin.un_i_data(after) >= upper(tx) + delay,
            }
          }
        },
      }
    },
  }
}

/// Any one owner, before the switch is due: the config keeps everything
/// but the switch.
fn cancel_upgrade(vault: ScriptHash, cfg_input: Input, cfg: List<Data>, tx: Transaction) -> Bool {
  expect [logics, pending, ..rest] = cfg
  expect Some([_, after]) = switch(pending)
  and {
    upper(tx) <= builtin.un_i_data(after),
    signed(cfg, tx) >= 1,
    writes_back(vault, cfg_input, builtin.constr_data(0, [logics, no_switch(), ..rest]), tx),
  }
}

/// Anyone, once the switch is due: the config takes the new logics and
/// keeps everything else.
fn activate_upgrade(vault: ScriptHash, cfg_input: Input, cfg: List<Data>, tx: Transaction) -> Bool {
  expect [_, pending, ..rest] = cfg
  expect Some([to, after]) = switch(pending)
  and {
    lower(tx) >= builtin.un_i_data(after),
    writes_back(vault, cfg_input, builtin.constr_data(0, [to, no_switch(), ..rest]), tx),
  }
}
