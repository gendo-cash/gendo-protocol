//// Golden CBOR for the SDK's SundaeSwap encoders (Task 6 parity test).
//// Run `aiken check -m golden` and copy the traced hex. Each test also
//// asserts the hex, so a drift in the encoding fails here first.

use aiken/cbor
use aiken/primitive/bytearray
use apps/sundae/types.{
  AnyOf, AnyPool, AtLeast, Cancel, Deployment, Fixed, OnlyPools, OrderDatum,
  OrderExtension, Place, PoolDatum, Script, Signature, SundaeRedeemer,
  SundaeSettings, Swap,
}
use cardano/address.{Address, Script as ScriptCred}
use cardano/transaction.{NoDatum}

fn hex(label: String, d: Data) -> ByteArray {
  let h = cbor.serialise(d)
  trace label: bytearray.to_hex(h)
  h
}

fn h28(b: Int) -> ByteArray {
  let base = #"00000000000000000000000000000000000000000000000000000000"
  bytearray.push(
    bytearray.push(
      bytearray.push(bytearray.push(bytearray.drop(base, 4), b), b),
      b,
    ),
    b,
  )
}

fn vault() -> Address {
  Address { payment_credential: ScriptCred(h28(0xaa)), stake_credential: None }
}

fn owner() {
  AnyOf {
    scripts: [
      Script { script_hash: h28(0xad) },
      AtLeast {
        required: 2,
        scripts: [
          Signature { key_hash: h28(0x1) },
          Signature { key_hash: h28(0x2) },
          Signature { key_hash: h28(0x3) },
        ],
      },
    ],
  }
}

fn order_datum() -> OrderDatum {
  OrderDatum {
    pool_ident: Some(h28(0xbb)),
    owner: owner(),
    max_protocol_fee: 2_500_000,
    destination: Fixed { address: vault(), datum: NoDatum },
    details: Swap {
      offer: (#"", #"", 10_000_000),
      min_received: (h28(0xcc), "TOKEN", 1_234),
    },
    extension: OrderExtension { deadline: 1_700_000_000_000, agent: h28(0xee) },
  }
}

fn pool_datum() -> PoolDatum {
  PoolDatum {
    identifier: h28(0xbb),
    assets: ((#"", #""), (h28(0xcc), "TOKEN")),
    circulating_lp: 5_000_000,
    bid_fees_per_10_thousand: 30,
    ask_fees_per_10_thousand: 30,
    fee_manager: None,
    market_open: 0,
    protocol_fees: 2_000_000,
  }
}

fn settings() -> SundaeSettings {
  SundaeSettings {
    pools: OnlyPools([h28(0xbb)]),
    max_slippage_bps: 500,
    max_protocol_fee: 2_500_000,
    max_order_ttl_ms: 3_600_000,
  }
}

test golden_order() {
  hex(@"order", order_datum()) == #"d8799fd8799f581cbbbbbbbb000000000000000000000000000000000000000000000000ffd87b9f9fd87f9f581cadadadad000000000000000000000000000000000000000000000000ffd87c9f029fd8799f581c01010101000000000000000000000000000000000000000000000000ffd8799f581c02020202000000000000000000000000000000000000000000000000ffd8799f581c03030303000000000000000000000000000000000000000000000000ffffffffff1a002625a0d8799fd8799fd87a9f581caaaaaaaa000000000000000000000000000000000000000000000000ffd87a80ffd87980ffd87a9f9f40401a00989680ff9f581ccccccccc00000000000000000000000000000000000000000000000045544f4b454e1904d2ffffd8799f1b0000018bcfe56800581ceeeeeeee000000000000000000000000000000000000000000000000ffff"
}

test golden_extension() {
  hex(
    @"extension",
    OrderExtension { deadline: 1_700_000_000_000, agent: h28(0xee) },
  ) == #"d8799f1b0000018bcfe56800581ceeeeeeee000000000000000000000000000000000000000000000000ff"
}

test golden_pool() {
  hex(@"pool", pool_datum()) == #"d8799f581cbbbbbbbb0000000000000000000000000000000000000000000000009f9f4040ff9f581ccccccccc00000000000000000000000000000000000000000000000045544f4b454effff1a004c4b40181e181ed87a80001a001e8480ff"
}

test golden_settings() {
  hex(@"settings", settings()) == #"d8799fd8799f9f581cbbbbbbbb000000000000000000000000000000000000000000000000ffff1901f41a002625a01a0036ee80ff"
}

test golden_settings_any() {
  hex(@"settings_any", SundaeSettings { ..settings(), pools: AnyPool }) == #"d8799fd87a801901f41a002625a01a0036ee80ff"
}

test golden_place() {
  let r: SundaeRedeemer = Place
  hex(@"place", r) == #"d87980"
}

test golden_cancel() {
  let r: SundaeRedeemer = Cancel
  hex(@"cancel", r) == #"d87a80"
}

test golden_deployment() {
  hex(
    @"deployment",
    Deployment {
      pool_script: h28(0x11),
      pool_policy: h28(0x22),
      order_script: h28(0x33),
    },
  ) == #"d8799f581c11111111000000000000000000000000000000000000000000000000581c22222222000000000000000000000000000000000000000000000000581c33333333000000000000000000000000000000000000000000000000ff"
}
