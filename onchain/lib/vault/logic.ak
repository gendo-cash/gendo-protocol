//// The shared logic: every vault's rules, run for the one vault its
//// redeemer names (the vault's forwarder checks the name). It judges each
//// redeemer of the tx: every spent input of that vault under its spend
//// redeemer, and a mint under its policy under its mint redeemer. Any other
//// script's input or mint is refused, so no second vault can ride along.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Script}
use cardano/transaction.{Input, Mint, Spend, Transaction, find_input}
use vault/allowance
use vault/hold
use vault/owner
use vault/pot
use vault/types.{
  Absorb, AgentSpend, AgentTrade, Cancel, CoSignedSpend, InitConfig,
  ManageAllowances, MintRedeemer, OwnerManage, Release, SpendRedeemer,
}

/// Walk every redeemer of `vault` in this tx: each spent input of the vault
/// under its spend redeemer, and a mint under its policy. Every Plutus-locked
/// input and every Plutus mint carries a redeemer (a ledger rule), so this
/// reaches all of them. Withdrawals, certificates, votes and proposals are the
/// paths' own rules.
fn walk(
  vault: ScriptHash,
  tx: Transaction,
  on_spend: fn(Input, SpendRedeemer) -> Bool,
  on_mint: fn(MintRedeemer) -> Bool,
) -> Bool {
  list.all(
    tx.redeemers,
    fn(Pair(purpose, raw)) {
      when purpose is {
        Spend(ref) -> {
          expect Some(input) = find_input(tx.inputs, ref)
          // The vault's script, whatever the stake part.
          expect input.output.address.payment_credential == Script(vault)
          expect redeemer: SpendRedeemer = raw
          on_spend(input, redeemer)
        }
        Mint(policy) -> {
          expect policy == vault
          expect redeemer: MintRedeemer = raw
          on_mint(redeemer)
        }
        _ -> True
      }
    },
  )
}

/// The logic split by path, so a tx only carries the code it uses. Each
/// refuses every path that isn't its own (and the forwarder's own paths), so
/// a vault's config may name all three. `logic` is the running one's hash.
///
/// Payments: an agent paying within limits, and the release of a held payment.
pub fn run_pay(vault: ScriptHash, logic: ScriptHash, tx: Transaction) -> Bool {
  walk(
    vault,
    tx,
    fn(input, redeemer) {
      when redeemer is {
        AgentSpend { intent_hash } ->
          allowance.agent_spend(input, vault, logic, intent_hash, tx)
        Release -> hold.release(input, vault, tx)
        _ -> False
      }
    },
    fn(_) { False },
  )
}

/// Trades: an agent's orders through an enabled app, and pots coming back.
pub fn run_trade(vault: ScriptHash, logic: ScriptHash, tx: Transaction) -> Bool {
  walk(
    vault,
    tx,
    fn(input, redeemer) {
      when redeemer is {
        AgentTrade { intent_hash } ->
          allowance.agent_trade(input, vault, logic, intent_hash, tx)
        Absorb -> pot.absorb(input, vault, logic, tx)
        _ -> False
      }
    },
    fn(_) { False },
  )
}

/// Owners: management, co-signed spends, cancelling a held payment, and the
/// vault's mints.
pub fn run_owner(vault: ScriptHash, tx: Transaction) -> Bool {
  walk(
    vault,
    tx,
    fn(input, redeemer) {
      when redeemer is {
        OwnerManage -> owner.owner_manage(input, vault, tx)
        CoSignedSpend { intent_hash } ->
          allowance.co_signed_spend(input, vault, intent_hash, tx)
        Cancel -> hold.cancel(input, vault, tx)
        _ -> False
      }
    },
    fn(redeemer) {
      when redeemer is {
        InitConfig -> owner.init_config(vault, tx)
        ManageAllowances -> allowance.manage_allowances(vault, tx)
      }
    },
  )
}
