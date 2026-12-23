// The SDK's SundaeSwap encoders against golden CBOR traced by Aiken itself
// (onchain/lib/apps/sundae/golden.test.ak). Compared as decoded Plutus data.
import { Constr, Data } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import {
  CANCEL, PLACE, orderDatumFromData, orderDatumToData, poolDatumFromData, poolDatumToData, settingsFromData, settingsToData,
  type SundaeOrder, type SundaeSettings,
} from "../../src/core/apps/sundae/data.js";

const G = {
  order: "d8799fd8799f581cbbbbbbbb000000000000000000000000000000000000000000000000ffd87b9f9fd87f9f581cadadadad000000000000000000000000000000000000000000000000ffd87c9f029fd8799f581c01010101000000000000000000000000000000000000000000000000ffd8799f581c02020202000000000000000000000000000000000000000000000000ffd8799f581c03030303000000000000000000000000000000000000000000000000ffffffffff1a002625a0d8799fd8799fd87a9f581caaaaaaaa000000000000000000000000000000000000000000000000ffd87a80ffd87980ffd87a9f9f40401a00989680ff9f581ccccccccc00000000000000000000000000000000000000000000000045544f4b454e1904d2ffffd8799f1b0000018bcfe56800581ceeeeeeee000000000000000000000000000000000000000000000000ffff",
  pool: "d8799f581cbbbbbbbb0000000000000000000000000000000000000000000000009f9f4040ff9f581ccccccccc00000000000000000000000000000000000000000000000045544f4b454effff1a004c4b40181e181ed87a80001a001e8480ff",
  settings: "d8799fd8799f9f581cbbbbbbbb000000000000000000000000000000000000000000000000ffff1901f41a002625a01a0036ee80ff",
  settings_any: "d8799fd87a801901f41a002625a01a0036ee80ff",
  place: "d87980",
  cancel: "d87a80",
};
const same = (sdkHex: string, golden: string) => expect(Data.from(sdkHex)).toEqual(Data.from(golden));
/** golden.test.ak's h28(b): four bytes b, then 24 zero bytes. */
const h28 = (b: string) => b.repeat(4) + "00".repeat(24);

const settings: SundaeSettings = { pools: [h28("bb")], maxSlippageBps: 500n, maxProtocolFee: 2_500_000n, maxOrderTtlMs: 3_600_000n };
const order: SundaeOrder = {
  poolIdent: h28("bb"),
  owner: { adapter: h28("ad"), owners: [h28("01"), h28("02"), h28("03")], threshold: 2n },
  maxProtocolFee: 2_500_000n,
  destination: { payment: { type: "Script", hash: h28("aa") }, stake: null },
  offer: { policy: "", name: "", amount: 10_000_000n },
  minReceived: { policy: h28("cc"), name: "544f4b454e", amount: 1_234n },
  deadline: 1_700_000_000_000n,
  agent: h28("ee"),
};

describe("SundaeSwap datums match the adapter's encoding", () => {
  it("settings listing pools", () => {
    same(settingsToData(settings), G.settings);
    expect(settingsFromData(G.settings)).toEqual(settings);
  });
  it("settings allowing any pool", () => {
    const any: SundaeSettings = { ...settings, pools: "any" };
    same(settingsToData(any), G.settings_any);
    expect(settingsFromData(G.settings_any)).toEqual(any);
  });
  it("an order: owner AnyOf[adapter, owners at threshold], Fixed vault destination without datum, Swap, extension {deadline, agent}", () => {
    same(orderDatumToData(order), G.order);
    expect(orderDatumFromData(G.order)).toEqual(order);
  });
  it("a pool, with fee_manager None", () => {
    const p = poolDatumFromData(G.pool);
    expect(p).toEqual({
      identifier: h28("bb"),
      assetA: { policy: "", name: "" },
      assetB: { policy: h28("cc"), name: "544f4b454e" },
      circulatingLp: 5_000_000n,
      bidFee: 30n,
      askFee: 30n,
      marketOpen: 0n,
      protocolFees: 2_000_000n,
    });
    same(poolDatumToData(p), G.pool);
  });
  it("a pool with a fee manager still decodes", () => {
    const withManager = Data.from(G.pool) as Constr<Data>;
    withManager.fields[5] = new Constr(0, [new Constr(0, [h28("01")])]); // Some(Signature)
    expect(poolDatumFromData(Data.to(withManager)).bidFee).toBe(30n);
  });
  it("the adapter's redeemers", () => {
    same(PLACE, G.place);
    same(CANCEL, G.cancel);
  });
  it("anything that isn't one of our orders doesn't decode as ours", () => {
    expect(orderDatumFromData(Data.to(0n))).toBeNull();
    const d = Data.from(G.order) as Constr<Data>;
    const variant = (i: number, v: Data) => {
      const c = new Constr(0, [...d.fields]);
      c.fields[i] = v;
      return Data.to(c);
    };
    expect(orderDatumFromData(variant(0, new Constr(1, [])))).toBeNull(); // no pool ident
    expect(orderDatumFromData(variant(1, new Constr(0, [h28("01")])))).toBeNull(); // owner a plain signature
    expect(orderDatumFromData(variant(3, new Constr(1, [])))).toBeNull(); // destination Self
    expect(orderDatumFromData(variant(4, new Constr(2, [[[ "", "", 1n ], [ "", "", 1n ]]])))).toBeNull(); // a Deposit
    expect(orderDatumFromData(variant(5, new Constr(0, [])))).toBeNull(); // extension without deadline/agent
  });
});
