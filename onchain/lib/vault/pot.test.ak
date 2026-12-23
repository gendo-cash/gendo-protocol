//// `Absorb`: pots merging into the allowance they name.

use aiken/cbor
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Mint, NoDatum, Output, Spend, Transaction,
  placeholder,
}
use vault/allowance_fixtures as afx
use vault/config.{canonical_address}
use vault/fixtures.{
  ada, agent_key, cfg_2_of_3, config_input, config_output, other_script,
  out_ref, output, owner_a, owner_b, plain_output, script_address_with_stake,
  vault, wallet, with_logic,
}
use vault/forwarder
use vault/logic
use vault/via_logic
use vault/pot
use vault/types.{
  Absorb, AllowanceDatum, AssetCap, ConfigDatum, OwnerManage, PotDatum, SpendRedeemer,
}
use vault/via_logic as vl

fn reinvesting() -> AllowanceDatum {
  AllowanceDatum { ..afx.base_datum(), reinvest: True }
}

fn allowance_input_of(d: AllowanceDatum) -> Input {
  Input {
    output_reference: out_ref(10),
    output: output(canonical_address(vault), afx.state_value(100, 1000), d),
  }
}

fn pot_of(n: Int, value: Assets, name: ByteArray) -> Input {
  let d: Data = PotDatum { allowance: name }
  Input { output_reference: out_ref(n), output: output(canonical_address(vault), value, d) }
}

fn pot(n: Int) -> Input {
  pot_of(n, assets.merge(ada(3), afx.usd(50)), afx.token())
}

fn sum(inputs: List<Input>) -> Assets {
  list.foldl(inputs, assets.zero, fn(i, acc) { assets.merge(acc, i.output.value) })
}

fn key_input() -> Input {
  Input { output_reference: out_ref(30), output: plain_output(wallet(agent_key), ada(5)) }
}

type Case {
  allowance: Input,
  pots: List<Input>,
  extra_inputs: List<Input>,
  outputs: List<Output>,
  cfg: ConfigDatum,
  mint: Assets,
  signers: List<ByteArray>,
}

fn continuing(allowance: Input, pots: List<Input>) -> Output {
  Output { ..allowance.output, value: assets.merge(allowance.output.value, sum(pots)) }
}

fn change() -> Output {
  plain_output(wallet(agent_key), assets.from_lovelace(4_700_000))
}

/// The tx an honest absorber builds: the allowance, its pots, a key input
/// for the fee; one continuing output and the fee's change.
fn base() -> Case {
  let allowance = allowance_input_of(reinvesting())
  let pots = [pot(20)]
  Case {
    allowance,
    pots,
    extra_inputs: [],
    outputs: [continuing(allowance, pots), change()],
    cfg: cfg_2_of_3(),
    mint: assets.zero,
    signers: [],
  }
}

fn of_pots(pots: List<Input>) -> Case {
  let c = base()
  Case { ..c, pots, outputs: [continuing(c.allowance, pots), change()] }
}

fn tx_of(c: Case) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: list.concat([c.allowance, ..c.pots], list.concat(c.extra_inputs, [key_input()])),
    reference_inputs: [config_input(c.cfg)],
    outputs: c.outputs,
    fee: 300_000,
    mint: c.mint,
    extra_signatories: c.signers,
  }
}

fn absorbs(c: Case) -> Bool {
  vl.absorb(c.allowance, vault, tx_of(c))
}

/// Two redeemers in one tx, each on the inputs of its side.
fn run(t: Transaction, redeemers: Pairs<Input, SpendRedeemer>) -> Bool {
  let rs =
    list.map(
      redeemers,
      fn(Pair(i, r)) {
        let d: Data = r
        Pair(Spend(i.output_reference), d)
      },
    )
  let w = with_logic(t, vault, rs)
  forwarder.runs_logic(vault, [fixtures.logic_hash], w) && via_logic.run(vault, w)
}

// ---------------------------------------------------------------------------
// What works

test absorb_one_pot() {
  absorbs(base())
}

test absorb_three_pots() {
  absorbs(of_pots([pot(20), pot(21), pot(22)]))
}

test absorb_ada_only_pot() {
  absorbs(of_pots([pot_of(20, ada(3), afx.token())]))
}

test absorb_by_stranger_needs_no_signature() {
  // Nobody signs: it only adds value to the allowance.
  absorbs(Case { ..base(), signers: [] })
}

test absorb_datum_hash_pot() {
  // A Minswap receiver: the order holds only a hash, so the output does too.
  let hash = blake2b_256(cbor.serialise(PotDatum { allowance: afx.token() }))
  let o = Output { ..pot(20).output, datum: DatumHash(hash) }
  absorbs(of_pots([Input { output_reference: out_ref(20), output: o }]))
}

test absorb_keeps_spent_and_window() {
  // The continuing datum is the input's, whatever `spent` says.
  let d = AllowanceDatum { ..reinvesting(), spent: [7_000_000, 3] }
  let a = allowance_input_of(d)
  let c = base()
  absorbs(Case { ..c, allowance: a, outputs: [continuing(a, c.pots), change()] })
}

test owners_sweep_a_pot() {
  // A pot needs no Absorb: any threshold of owners treats it as treasury.
  let p = pot(20)
  vl.owner_manage(p, vault, fixtures.tx([p], [config_input(cfg_2_of_3())], [], [owner_a, owner_b]))
}

test one_owner_cannot_sweep_a_pot() {
  let p = pot(20)
  !vl.owner_manage(p, vault, fixtures.tx([p], [config_input(cfg_2_of_3())], [], [owner_a]))
}

// ---------------------------------------------------------------------------
// Value

test absorb_short_of_the_pots() fail {
  let c = base()
  let o = Output { ..continuing(c.allowance, c.pots), value: assets.merge(continuing(c.allowance, c.pots).value, assets.from_lovelace(-1)) }
  absorbs(Case { ..c, outputs: [o, change()] })
}

test absorb_over_the_pots() fail {
  // Conservation is exact: an extra lovelace is refused too.
  let c = base()
  let o = Output { ..continuing(c.allowance, c.pots), value: assets.merge(continuing(c.allowance, c.pots).value, assets.from_lovelace(1)) }
  absorbs(Case { ..c, outputs: [o, change()] })
}

test absorb_missing_a_token() fail {
  let c = base()
  let o = Output { ..continuing(c.allowance, c.pots), value: assets.merge(continuing(c.allowance, c.pots).value, afx.usd(-1)) }
  absorbs(Case { ..c, outputs: [o, change()] })
}

test absorb_second_vault_output() fail {
  // Part of the value must not leave as a second output at the vault.
  let c = base()
  absorbs(Case { ..c, outputs: [continuing(c.allowance, c.pots), plain_output(canonical_address(vault), ada(1)), change()] })
}

test absorb_second_vault_output_with_a_stake_part() fail {
  let c = base()
  absorbs(Case { ..c, outputs: [continuing(c.allowance, c.pots), plain_output(script_address_with_stake(afx.stake_x), ada(1)), change()] })
}

// ---------------------------------------------------------------------------
// The continuing output

test absorb_changes_the_datum() fail {
  let c = base()
  let bumped: Data = AllowanceDatum { ..reinvesting(), max_fee: 5_000_000 }
  absorbs(Case { ..c, outputs: [Output { ..continuing(c.allowance, c.pots), datum: InlineDatum(bumped) }, change()] })
}

test absorb_resets_spent() fail {
  let c = base()
  let reset: Data = AllowanceDatum { ..reinvesting(), spent: [1, 0] }
  let a = allowance_input_of(AllowanceDatum { ..reinvesting(), spent: [1000, 0] })
  absorbs(Case { ..c, allowance: a, outputs: [Output { ..continuing(a, c.pots), datum: InlineDatum(reset) }, change()] })
}

test absorb_moves_the_allowance_off_canonical() fail {
  let c = base()
  absorbs(Case { ..c, outputs: [Output { ..continuing(c.allowance, c.pots), address: script_address_with_stake(afx.stake_x) }, change()] })
}

test absorb_adds_a_reference_script() fail {
  let c = base()
  absorbs(Case { ..c, outputs: [Output { ..continuing(c.allowance, c.pots), reference_script: Some(#"aa") }, change()] })
}

// ---------------------------------------------------------------------------
// The inputs

test absorb_no_pots() fail {
  // At least one pot: a bare allowance spend isn't an absorb.
  let c = base()
  absorbs(Case { ..c, pots: [], outputs: [c.allowance.output, change()] })
}

test absorb_pot_names_another_allowance() fail {
  let p = pot_of(20, ada(3), #"0a0a")
  absorbs(of_pots([p]))
}

test absorb_second_allowance_input() fail {
  // Another allowance token's UTxO slipped in as a "pot".
  let other = Input { output_reference: out_ref(20), output: output(canonical_address(vault), assets.merge(ada(3), assets.from_asset(vault, #"0a0a", 1)), reinvesting()) }
  absorbs(of_pots([other]))
}

test absorb_treasury_input() fail {
  absorbs(of_pots([pot(20), fixtures.treasury_input(21, 50)]))
}

test absorb_held_input() fail {
  let held = Input { output_reference: out_ref(21), output: afx.held(afx.untrusted(), ada(3), afx.release_ok()) }
  absorbs(of_pots([pot(20), held]))
}

test absorb_config_input() fail {
  let cfg = Input { output_reference: out_ref(21), output: config_output(cfg_2_of_3()) }
  absorbs(of_pots([pot(20), cfg]))
}

test absorb_pot_holds_a_vault_token() fail {
  let v = assets.merge(ada(3), assets.from_asset(vault, afx.token(), 1))
  absorbs(of_pots([pot_of(20, v, afx.token())]))
}

test absorb_pot_with_junk_token() fail {
  // A forged pot can't push tokens the allowance doesn't list into it.
  let v = assets.merge(ada(3), assets.from_asset(afx.junk_policy, "JUNK", 1))
  absorbs(of_pots([pot_of(20, v, afx.token())]))
}

test absorb_pot_off_canonical() fail {
  let p = pot(20)
  let o = Output { ..p.output, address: script_address_with_stake(afx.stake_x) }
  absorbs(of_pots([Input { ..p, output: o }]))
}

test absorb_pot_without_a_datum() fail {
  let p = pot(20)
  absorbs(of_pots([Input { ..p, output: Output { ..p.output, datum: NoDatum } }]))
}

test absorb_pot_with_a_wrong_hash() fail {
  let p = pot(20)
  let hash = blake2b_256(cbor.serialise(PotDatum { allowance: #"0a0a" }))
  absorbs(of_pots([Input { ..p, output: Output { ..p.output, datum: DatumHash(hash) } }]))
}

test absorb_allowance_off_canonical() fail {
  let c = base()
  let a = Input { ..c.allowance, output: Output { ..c.allowance.output, address: script_address_with_stake(afx.stake_x) } }
  absorbs(Case { ..c, allowance: a, outputs: [Output { ..continuing(a, c.pots), address: script_address_with_stake(afx.stake_x) }, change()] })
}

test absorb_allowance_off_canonical_coming_home() fail {
  // An off-canonical allowance can't use Absorb, even returning to the
  // canonical address.
  let c = base()
  let a = Input { ..c.allowance, output: Output { ..c.allowance.output, address: script_address_with_stake(afx.stake_x) } }
  let home = Output { ..continuing(a, c.pots), address: canonical_address(vault) }
  absorbs(Case { ..c, allowance: a, outputs: [home, change()] })
}

test absorb_garbage_allowance_datum() fail {
  let c = base()
  let bad: Data = 42
  let a = Input { ..c.allowance, output: Output { ..c.allowance.output, datum: InlineDatum(bad) } }
  absorbs(Case { ..c, allowance: a, outputs: [continuing(a, c.pots), change()] })
}

test absorb_config_token_as_allowance() fail {
  // The config NFT's holder can't be the allowance.
  let c = base()
  let a = Input { output_reference: out_ref(10), output: config_output(cfg_2_of_3()) }
  absorbs(Case { ..c, allowance: a, outputs: [continuing(a, c.pots), change()] })
}

test absorb_two_allowance_tokens() fail {
  let c = base()
  let v = assets.merge(c.allowance.output.value, assets.from_asset(vault, #"0a0a", 1))
  let a = Input { ..c.allowance, output: Output { ..c.allowance.output, value: v } }
  absorbs(Case { ..c, allowance: a, outputs: [continuing(a, c.pots), change()] })
}

// ---------------------------------------------------------------------------
// Rules of the tx

test absorb_non_reinvest_allowance() fail {
  // Anyone may absorb, so only allowances whose owners opted in are exposed.
  let c = base()
  let a = allowance_input_of(afx.base_datum())
  absorbs(Case { ..c, allowance: a, outputs: [continuing(a, c.pots), change()] })
}

test absorb_while_paused() fail {
  absorbs(Case { ..base(), cfg: ConfigDatum { ..cfg_2_of_3(), paused: True } })
}

test absorb_with_a_mint() fail {
  absorbs(Case { ..base(), mint: assets.from_asset(afx.junk_policy, "J", 1) })
}

test absorb_with_a_vault_burn() fail {
  // A vault mint carries its own redeemer, so Absorb can't be mixed with one.
  let c = base()
  let t = Transaction { ..tx_of(c), mint: assets.from_asset(vault, afx.token(), -1) }
  vl.absorb(c.allowance, vault, t)
}

fn with_extra(f: fn(Transaction) -> Transaction) -> Bool {
  let c = base()
  let raw = tx_of(c)
  let t = with_logic(raw, vault, [Pair(Spend(c.allowance.output_reference), redeemer()), Pair(Spend(out_ref(20)), redeemer())])
  via_logic.run(vault, f(t))
}

fn redeemer() -> Data {
  let r: Data = Absorb
  r
}

test absorb_alone_is_accepted_by_the_helper() {
  // The fixture for the three tests below, unchanged.
  with_extra(fn(t) { t })
}

test absorb_with_a_second_withdrawal() fail {
  with_extra(fn(t) { Transaction { ..t, withdrawals: [Pair(Script(afx.adapter), 0), ..t.withdrawals] } })
}

test absorb_with_a_certificate() fail {
  with_extra(fn(t) { Transaction { ..t, certificates: [RegisterCredential { credential: Script(afx.adapter), deposit: Never }] } })
}

test absorb_with_a_treasury_donation() fail {
  with_extra(fn(t) { Transaction { ..t, treasury_donation: Some(1) } })
}

// ---------------------------------------------------------------------------
// Combined with other paths

test pot_absorbed_while_the_allowance_is_owner_managed() fail {
  // The pot's Absorb only passes when the allowance itself is absorbing.
  let c = base()
  let t = Transaction { ..tx_of(c), extra_signatories: [owner_a, owner_b] }
  expect [p, ..] = c.pots
  run(t, [Pair(c.allowance, OwnerManage), Pair(p, Absorb)])
}

fn pot_side_accepts(allowance_redeemer: SpendRedeemer) -> Bool {
  let c = base()
  expect [p, ..] = c.pots
  let raw: Data = allowance_redeemer
  pot.absorb(p, vault, other_script, Transaction { ..tx_of(c), redeemers: [Pair(Spend(c.allowance.output_reference), raw)] })
}

test pot_side_accepts_an_absorbing_allowance() {
  pot_side_accepts(Absorb)
}

test pot_side_refuses_an_owner_managed_allowance() fail {
  pot_side_accepts(OwnerManage)
}

test pot_side_refuses_a_trading_allowance() fail {
  pot_side_accepts(types.AgentTrade { intent_hash: afx.intent })
}

test pot_absorbed_with_no_allowance_in_the_tx() fail {
  let p = pot(20)
  let t = Transaction { ..tx_of(base()), inputs: [p, key_input()] }
  run(t, [Pair(p, Absorb)])
}

test absorb_with_an_agent_spend_input() fail {
  // The agent path stays single-input: a pot can't ride along it.
  let c = base()
  let t = Transaction { ..tx_of(c), extra_signatories: [agent_key] }
  expect [p, ..] = c.pots
  run(t, [Pair(c.allowance, types.AgentSpend { intent_hash: afx.intent }), Pair(p, Absorb)])
}

test absorb_and_owner_manage_cannot_share_a_tx() {
  // The split logics each refuse the other's paths: owners sweep a pot in
  // their own tx, and an absorb runs alone.
  let c = base()
  let t = Transaction { ..tx_of(c), extra_signatories: [owner_a, owner_b] }
  expect [p, ..] = c.pots
  !run(t, [Pair(c.allowance, Absorb), Pair(p, OwnerManage)])
}

test other_vault_pot_in_the_tx() fail {
  // A pot at another vault's address: the logic runs for one vault only.
  let c = base()
  let w = Input { output_reference: out_ref(21), output: output(Address { payment_credential: Script(other_script), stake_credential: None }, ada(3), PotDatum { allowance: afx.token() }) }
  run(Transaction { ..tx_of(c), inputs: [w, ..tx_of(c).inputs] }, [Pair(c.allowance, Absorb), Pair(w, Absorb)])
}

test agent_cannot_mint_a_pot_directly() fail {
  // Only an order's receiver writes a pot: the agent path takes every
  // non-continuing output at the vault as a held payment, and a pot isn't.
  let s = afx.default()
  let forged: Data = PotDatum { allowance: afx.token() }
  vl.agent_spend(afx.allowance_input(s), vault, afx.intent, afx.build(afx.Scenario { ..s, payments: [output(canonical_address(vault), ada(5), forged)] }))
}

test absorb_merging_a_vault_token_under_owner_manage() fail {
  // Owners may sweep a pot, but a UTxO holding a vault token isn't one: it
  // can't be merged into a budget, whatever redeemer it's spent under.
  let c = base()
  // Listed in the caps, so only the no-vault-token rule stands in the way.
  let d = AllowanceDatum { ..reinvesting(), caps: list.concat(reinvesting().caps, [AssetCap { policy: vault, name: #"0a0a", window_cap: 1, tx_cap: 1 }]), spent: [0, 0, 0] }
  let allowance = allowance_input_of(d)
  let v = assets.merge(ada(3), assets.from_asset(vault, #"0a0a", 1))
  let p = pot_of(20, v, afx.token())
  let t = Transaction { ..tx_of(Case { ..c, allowance, pots: [p], outputs: [continuing(allowance, [p]), change()] }), extra_signatories: [owner_a, owner_b] }
  run(t, [Pair(allowance, Absorb), Pair(p, OwnerManage)])
}

fn allowance_side_accepts(extra: Assets) -> Bool {
  let d = AllowanceDatum { ..reinvesting(), caps: list.concat(reinvesting().caps, [AssetCap { policy: vault, name: #"0a0a", window_cap: 1, tx_cap: 1 }]), spent: [0, 0, 0] }
  let allowance = allowance_input_of(d)
  let p = pot_of(20, assets.merge(ada(3), extra), afx.token())
  let t = tx_of(Case { ..base(), allowance, pots: [p], outputs: [continuing(allowance, [p]), change()] })
  pot.absorb(allowance, vault, fixtures.logic_hash, with_logic(t, vault, [Pair(Spend(allowance.output_reference), redeemer())]))
}

test allowance_side_accepts_a_pot_without_vault_tokens() {
  allowance_side_accepts(assets.zero)
}

test allowance_side_refuses_a_pot_holding_a_vault_token() fail {
  allowance_side_accepts(assets.from_asset(vault, #"0a0a", 1))
}

test pot_datum_is_one_field() {
  // A single-field record: unlike every other datum at the vault.
  let d: Data = PotDatum { allowance: #"aa" }
  if d is p: PotDatum {
    p.allowance == #"aa"
  } else {
    False
  }
}

// ---------------------------------------------------------------------------
// Golden encodings: sdk/test/unit/pots.test.ts holds the same bytes.

const golden_name: ByteArray =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

test golden_pot_datum() {
  // Plutus `serialiseData`: Constr 0, an indefinite list, the bytes.
  cbor.serialise(PotDatum { allowance: golden_name }) == #"d8799f581cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbff"
}

test golden_absorb_redeemer() {
  // Appended last: index 6.
  cbor.serialise(Absorb) == #"d87f80"
}

test golden_pot_hash() {
  pot.pot_datum_hash(golden_name) == blake2b_256(#"d8799f581cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbff")
}

test golden_allowance_ends_with_reinvest() {
  // The tenth field: Constr 1 (True) as the last field of the record.
  let d: Data = AllowanceDatum { ..afx.base_datum(), reinvest: True }
  let bytes = cbor.serialise(d)
  let n = bytearray.length(bytes)
  bytearray.slice(bytes, n - 4, n - 1) == #"d87a80ff" && bytearray.at(bytes, n - 1) == 0xff
}
