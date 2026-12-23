use cardano/address.{Credential}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use vault/guard as rules
use vault/registration.{publish_ok}
use vault/types.{LogicRedeemer}

/// The guard (lib/vault/guard.ak), one per network, frozen: every vault's
/// forwarder accepts it next to its logics, for the owners' override and
/// switching logics. Parameterised by how long a switch waits.
validator guard(upgrade_delay_ms: Int) {
  withdraw(redeemer: LogicRedeemer, _account: Credential, tx: Transaction) {
    rules.run(redeemer.vault, upgrade_delay_ms, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    publish_ok(certificate)
  }

  else(_) {
    fail
  }
}
