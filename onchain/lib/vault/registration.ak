//// What the shared scripts (the logics and the guard) allow for their stake
//// credentials.

use cardano/certificate.{
  AlwaysAbstain, Certificate, DelegateCredential, DelegateVote,
  RegisterAndDelegateCredential, RegisterCredential,
}

/// Registration, and vote delegation to "always abstain" only, so
/// withdraw-zero works in any era. Nobody can unregister one or delegate it
/// anywhere else, so nobody can switch every vault off.
pub fn publish_ok(certificate: Certificate) -> Bool {
  when certificate is {
    RegisterCredential { .. } -> True
    // A future era may want script credentials to delegate their vote before
    // withdrawing: "always abstain" is the one delegation that serves nobody.
    DelegateCredential { delegate: DelegateVote(AlwaysAbstain), .. } -> True
    RegisterAndDelegateCredential { delegate: DelegateVote(AlwaysAbstain), .. } ->
      True
    _ -> False
  }
}
