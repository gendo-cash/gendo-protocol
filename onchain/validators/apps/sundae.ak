use aiken/collection/list
use aiken/crypto.{ScriptHash}
use apps/sundae/cancel
use apps/sundae/fixtures as sfx
use apps/sundae/place
use apps/sundae/types.{
  Cancel, Deployment, OnlyPools, OrderDatum, Place, SundaeRedeemer,
  SundaeSettings,
}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/certificate.{
  AlwaysAbstain, AlwaysNoConfidence, Certificate, DelegateBlockProduction,
  DelegateBoth, DelegateCredential, DelegateVote, RegisterAndDelegateCredential,
  RegisterCredential, Registered, UnregisterCredential,
}
use cardano/transaction.{Transaction, placeholder}
use vault/fixtures
use vault/types.{AppConfig, ConfigDatum, max_owners} as vt

/// The SundaeSwap V3 adapter, one per network, parameterized by Sundae's
/// deployment. Vaults opt in by listing its hash in their config. `Place`
/// is the agent's trade; `Cancel` is anyone's (the checks are in cancel.ak).
validator sundae(
  pool_script: ScriptHash,
  pool_policy: PolicyId,
  order_script: ScriptHash,
) {
  withdraw(redeemer: SundaeRedeemer, account: Credential, tx: Transaction) {
    expect Script(own) = account
    let dep = Deployment { pool_script, pool_policy, order_script }
    when redeemer is {
      Place -> place.place(own, dep, tx)
      Cancel -> cancel.cancel(own, dep, tx)
    }
  }

  /// Registration, and vote delegation to "always abstain" only, so
  /// withdraw-zero works in any era. Nobody can unregister it or delegate
  /// it anywhere else, so nobody can switch trading off for every vault.
  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      // A future era may want script credentials to delegate their vote before
      // withdrawing: "always abstain" is the one delegation that serves nobody.
      DelegateCredential { delegate: DelegateVote(AlwaysAbstain), .. } -> True
      RegisterAndDelegateCredential {
        delegate: DelegateVote(AlwaysAbstain),
        ..
      } -> True
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Wiring through the compiled entry points.

test wiring_place_ok() {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Place, Script(sfx.adapter), sfx.build(sfx.case()))
}

test wiring_cancel_ok() {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Cancel, Script(sfx.adapter), sfx.build_cancel(sfx.cancel_case()))
}

test wiring_place_redeemer_on_cancel_tx_refused() fail {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Place, Script(sfx.adapter), sfx.build_cancel(sfx.cancel_case()))
}

test wiring_cancel_redeemer_on_place_tx_refused() fail {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Cancel, Script(sfx.adapter), sfx.build(sfx.case()))
}

test wiring_key_credential_refused() fail {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Place, VerificationKey(sfx.adapter), sfx.build(sfx.case()))
}

test wiring_other_deployment_refused() fail {
  let d = sfx.dep()
  sundae.withdraw(d.pool_script, d.pool_policy, sfx.pool_script, Place, Script(sfx.adapter), sfx.build(sfx.case()))
}

test publish_register_ok() {
  let d = sfx.dep()
  sundae.publish(d.pool_script, d.pool_policy, d.order_script, Void, RegisterCredential { credential: Script(sfx.adapter), deposit: Never }, placeholder)
}

test publish_unregister_refused() {
  let d = sfx.dep()
  !sundae.publish(d.pool_script, d.pool_policy, d.order_script, Void, UnregisterCredential { credential: Script(sfx.adapter), refund: Never }, placeholder)
}

test publish_delegate_vote_abstain_ok() {
  sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, DelegateCredential { credential: Script(sfx.adapter), delegate: DelegateVote(AlwaysAbstain) }, placeholder)
}

test publish_register_and_abstain_ok() {
  sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, RegisterAndDelegateCredential { credential: Script(sfx.adapter), delegate: DelegateVote(AlwaysAbstain), deposit: 2_000_000 }, placeholder)
}

test publish_delegate_elsewhere_refused() {
  // Only "always abstain": never a pool, a DRep or no-confidence, so nobody
  // can make the credential's rewards or votes count for anyone.
  and {
    !sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, DelegateCredential { credential: Script(sfx.adapter), delegate: DelegateVote(AlwaysNoConfidence) }, placeholder),
    !sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, DelegateCredential { credential: Script(sfx.adapter), delegate: DelegateVote(Registered(Script(sfx.adapter))) }, placeholder),
    !sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, DelegateCredential { credential: Script(sfx.adapter), delegate: DelegateBlockProduction { stake_pool: #"00" } }, placeholder),
    !sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, DelegateCredential { credential: Script(sfx.adapter), delegate: DelegateBoth { stake_pool: #"00", delegate_representative: AlwaysAbstain } }, placeholder),
    !sundae.publish(sfx.dep().pool_script, sfx.dep().pool_policy, sfx.dep().order_script, Void, RegisterAndDelegateCredential { credential: Script(sfx.adapter), delegate: DelegateBlockProduction { stake_pool: #"00" }, deposit: 2_000_000 }, placeholder),
  }
}

// ---------------------------------------------------------------------------
// Budget at maximum sizes. scripts/budget.sh adds bench_sundae_place_3_orders
// to bench_agent_trade_max_sizes (both run in the same tx); the cancel bench
// is a tx of its own.

/// A config with the most owners, all required.
fn max_cfg(apps: List<AppConfig>) -> ConfigDatum {
  ConfigDatum {
    ..fixtures.cfg_2_of_3(),
    owners: list.indexed_map(list.repeat(0, max_owners), fn(i, _) { fixtures.key(i) }),
    threshold: max_owners,
    apps: apps,
  }
}

fn max_owner_datum(cfg: ConfigDatum) -> OrderDatum {
  OrderDatum {
    ..sfx.order_datum(),
    owner: place.expected_owner(sfx.adapter, cfg.owners, cfg.threshold),
  }
}

test bench_sundae_place_3_orders() {
  let d = sfx.dep()
  let s: Data =
    SundaeSettings {
      ..sfx.settings(),
      pools: OnlyPools([#"01", #"02", #"03", #"04", #"05", #"06", #"07", sfx.ident]),
    }
  let other = fn(n: ByteArray, i: Int) { AppConfig { name: n, adapter: fixtures.key(140 + i), order_script: fixtures.key(150 + i), settings: Void } }
  let apps = [other("a", 0), other("b", 1), other("c", 2), sfx.app(s)]
  let cfg = max_cfg(apps)
  let o = sfx.order(max_owner_datum(cfg))
  let c =
    sfx.Case {
      ..sfx.case(),
      settings: s,
      granted: ["a", "b", "c", "sundae"],
      apps: apps,
      orders: [o, o, o],
    }
  let t = sfx.build(c)
  let t =
    Transaction {
      ..t,
      reference_inputs: [fixtures.config_input(cfg), ..c.pools],
    }
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Place, Script(sfx.adapter), t)
}

test bench_sundae_cancel_3_orders() {
  let d = sfx.dep()
  let od = max_owner_datum(max_cfg([]))
  let v = sfx.order_value()
  let c =
    sfx.CancelCase {
      ..sfx.cancel_case(),
      orders: [
        sfx.order_input(0, v, od),
        sfx.order_input(1, v, od),
        sfx.order_input(2, v, od),
      ],
      outputs: [sfx.refund(assets.merge(v, assets.merge(v, v)))],
    }
  sundae.withdraw(d.pool_script, d.pool_policy, d.order_script, Cancel, Script(sfx.adapter), sfx.build_cancel(c))
}
