// Mission pots: the encodings every layer shares, and the off-chain mirror of the adapters' receiver rule.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Constr, Data, type UTxO } from "@lucid-evolution/lucid";
import { potsAt } from "../../src/core/pots.js";
import { allowanceFromData, allowanceToData, allowanceToPlutus, potDatumHash, potFromData, potToData, spendRedeemer, type AllowanceDatum } from "../../src/core/data.js";
import { blake2b256 } from "../../src/core/vault.js";
import { fromHex } from "../../src/core/bytes.js";
import { orderDatumFromData as msFromData, orderDatumToData as msToData, settingsToData, type MinswapOrder } from "../../src/core/apps/minswap/data.js";
import { tradeProblems } from "../../src/core/apps/minswap/rules.js";
import { orderDatumFromData as suFromData, orderDatumToData as suToData, type SundaeOrder } from "../../src/core/apps/sundae/data.js";
import { cancelProblems, placeProblems } from "../../src/core/apps/sundae/rules.js";
import { expiredOrders } from "../../src/core/apps/sundae/cancel.js";
import { sundaeAdapter, sundaeNetwork } from "../../src/core/apps/sundae/adapter.js";
import { settingsToData as suSettings } from "../../src/core/apps/sundae/data.js";
import { blockfrostQuery } from "../../src/core/idempotency.js";
import { fromPlutusAddress } from "../../src/core/address.js";

const h = (b: string, n = 28) => b.repeat(n);
const al: AllowanceDatum = {
  agent: h("aa"), destinations: [], caps: [{ policy: "", name: "", windowCap: 5n, txCap: 1n }], spent: [0n], windowStart: 0n, periodMs: 1n, expiresAt: 2n, maxFee: 0n, apps: [], reinvest: true,
};

describe("reinvest in the allowance datum", () => {
  it("round-trips, on and off", () => {
    expect(allowanceFromData(allowanceToData(al))).toEqual(al);
    expect(allowanceFromData(allowanceToData({ ...al, reinvest: false }))).toEqual({ ...al, reinvest: false });
  });
  it("is the tenth field, a Bool", () => {
    const c = allowanceToPlutus(al);
    expect(c.fields.length).toBe(10);
    expect(c.fields[9]).toEqual(new Constr(1, []));
  });
  it("reads a nine-field datum (an older vault) with reinvest off", () => {
    const c = allowanceToPlutus(al);
    expect(allowanceFromData(Data.to(new Constr(0, c.fields.slice(0, 9)))).reinvest).toBe(false);
  });
});

describe("the pot datum", () => {
  const name = h("bb");
  it("matches the Aiken encoding byte for byte", () => {
    // onchain/lib/vault/pot.test.ak `golden_pot`: Constr 0 [28 bytes of bb].
    expect(potToData(name)).toBe(`d8799f581c${name}ff`);
  });
  it("hashes as the ledger hashes a datum", () => {
    expect(potDatumHash(name)).toBe(blake2b256(fromHex(potToData(name))));
  });
  it("round-trips and refuses other shapes", () => {
    expect(potFromData(potToData(name))).toEqual({ allowance: name });
    expect(() => potFromData(Data.to(new Constr(0, [])))).toThrow();
    expect(() => potFromData(Data.to(new Constr(0, ["aa"])))).toThrow(); // not an allowance token name
    expect(() => potFromData(Data.to(new Constr(1, [name])))).toThrow();
  });
  it("Absorb is the seventh constructor", () => {
    expect(spendRedeemer({ kind: "Absorb" })).toBe(Data.to(new Constr(6, [])));
  });
});

const receiver = { payment: { type: "Script" as const, hash: h("0a") }, stake: null };
const msOrder: MinswapOrder = { adapter: h("ad"), receiver, lp: { policy: h("01"), name: h("02", 32) }, aToB: true, amount: 5n, minimumReceive: 4n, maxBatcherFee: 1n, expiry: 9n, tip: 1n };

describe("Minswap's receiver datum", () => {
  it("names the pot by its hash, both receivers", () => {
    const pot = potDatumHash(h("bb"));
    const d = Data.from(msToData({ ...msOrder, potHash: pot })) as Constr<Data>;
    expect(d.fields[2]).toEqual(new Constr(1, [pot]));
    expect(d.fields[4]).toEqual(new Constr(1, [pot]));
    expect(msFromData(msToData({ ...msOrder, potHash: pot }))).toEqual({ ...msOrder, potHash: pot });
  });
  it("stays no-datum without a pot, and refuses other shapes", () => {
    expect(msFromData(msToData(msOrder))).toEqual(msOrder);
    const inline = Data.from(msToData(msOrder)) as Constr<Data>;
    inline.fields[2] = new Constr(2, [potDatumHash(h("bb"))]);
    expect(msFromData(Data.to(inline))).toBeNull();
    const mixed = Data.from(msToData({ ...msOrder, potHash: potDatumHash(h("bb")) })) as Constr<Data>;
    mixed.fields[4] = new Constr(0, []);
    expect(msFromData(Data.to(mixed))).toBeNull();
  });
  it("the mirror refuses a receiver that isn't this budget's pot", () => {
    const pool = { assetA: { policy: "", name: "" }, assetB: { policy: h("7c"), name: "544f" }, totalLiquidity: 1n, reserveA: 10n ** 12n, reserveB: 2n * 10n ** 12n, feeA: 30n, feeB: 30n };
    const config = { owners: [h("a1")], threshold: 1n, paused: false, maxTxValidityMs: 1n, holdMs: 0n, apps: [{ name: "minswap", adapter: h("ad"), orderScript: h("0d"), settings: settingsToData({ pools: "any", maxSlippageBps: 300n, maxBatcherFee: 2_000_000n, maxOrderTtlMs: 600_000n, maxCancelTip: 500_000n }) }] };
    const allowance = { ...al, reinvest: false, apps: ["minswap"] };
    const args = { config, allowance, adapter: h("ad"), lpPolicy: h("01"), vault: receiver, upper: 1n, pool, orderValue: { lovelace: 1n } };
    const potHash = potDatumHash(h("bb"));
    expect(tradeProblems({ ...args, order: { ...msOrder, potHash }, potHash: undefined } as never).join()).toMatch(/proceeds/);
    expect(tradeProblems({ ...args, order: msOrder, potHash } as never).join()).toMatch(/proceeds/);
    expect(tradeProblems({ ...args, order: { ...msOrder, potHash }, potHash } as never).join()).not.toMatch(/proceeds/);
  });
});

const suOrder: SundaeOrder = {
  poolIdent: h("1d"), owner: { adapter: h("ad"), owners: [h("a1")], threshold: 1n }, maxProtocolFee: 1n, destination: receiver,
  offer: { policy: "", name: "", amount: 5n }, minReceived: { policy: h("5e"), name: "544f", amount: 4n }, deadline: 9n, agent: h("e5"),
};

describe("Sundae's destination datum", () => {
  it("carries the pot inline, and round-trips", () => {
    const d = Data.from(suToData({ ...suOrder, pot: h("bb") })) as Constr<Data>;
    expect((d.fields[3] as Constr<Data>).fields[1]).toEqual(new Constr(2, [new Constr(0, [h("bb")])]));
    expect(suFromData(suToData({ ...suOrder, pot: h("bb") }))).toEqual({ ...suOrder, pot: h("bb") });
    expect(suFromData(suToData(suOrder))).toEqual(suOrder);
  });
  it("refuses another datum on the destination", () => {
    const d = Data.from(suToData(suOrder)) as Constr<Data>;
    (d.fields[3] as Constr<Data>).fields[1] = new Constr(1, [h("cc", 32)]); // DatumHash
    expect(suFromData(Data.to(d))).toBeNull();
  });
  it("one cancel, one destination, datum included", () => {
    const orders = [{ order: suOrder, value: { lovelace: 5n } }, { order: { ...suOrder, pot: h("bb") }, value: { lovelace: 5n } }];
    expect(cancelProblems({ orders, signers: [h("e5")], refunded: { lovelace: 10n } }).join()).toMatch(/one vault/);
  });
});

describe("a reinvesting budget can't buy what it couldn't bring back", () => {
  const unit = { policy: h("7c"), name: "544f" };
  const pool = { assetA: { policy: "", name: "" }, assetB: unit, totalLiquidity: 1n, reserveA: 10n ** 12n, reserveB: 2n * 10n ** 12n, feeA: 30n, feeB: 30n };
  const config = { owners: [h("a1")], threshold: 1n, paused: false, maxTxValidityMs: 1n, holdMs: 0n, apps: [{ name: "minswap", adapter: h("ad"), orderScript: h("0d"), settings: settingsToData({ pools: "any", maxSlippageBps: 300n, maxBatcherFee: 2_000_000n, maxOrderTtlMs: 600_000n, maxCancelTip: 500_000n }) }] };
  const args = { config, adapter: h("ad"), lpPolicy: h("01"), vault: receiver, upper: 1n, pool, orderValue: { lovelace: 1n }, order: { ...msOrder, potHash: potDatumHash(h("bb")) }, potHash: potDatumHash(h("bb")) };
  it("Minswap: a buy of a token the budget has no limit for is refused", () => {
    expect(tradeProblems({ ...args, allowance: { ...al, apps: ["minswap"] } } as never).join()).toMatch(/no limit for the token/);
    expect(tradeProblems({ ...args, allowance: { ...al, apps: ["minswap"], caps: [...al.caps, { ...unit, windowCap: 5n, txCap: 1n }], spent: [0n, 0n] } } as never).join()).not.toMatch(/no limit for the token/);
  });
  it("Minswap: selling for ADA is always fine", () => {
    const sell = { ...args, order: { ...args.order, aToB: false }, allowance: { ...al, apps: ["minswap"] } };
    expect(tradeProblems(sell as never).join()).not.toMatch(/no limit for the token/);
  });
  it("without reinvest the rule doesn't apply: proceeds go to the treasury", () => {
    expect(tradeProblems({ ...args, order: msOrder, potHash: undefined, allowance: { ...al, apps: ["minswap"], reinvest: false } } as never).join()).not.toMatch(/no limit for the token/);
  });
  it("Sundae: the same", () => {
    const pool2 = { identifier: suOrder.poolIdent, assetA: { policy: "", name: "" }, assetB: { policy: h("5e"), name: "544f" }, circulatingLp: 1n, bidFee: 30n, askFee: 30n, marketOpen: 0n, protocolFees: 0n };
    const app = { name: "sundae", adapter: h("ad"), orderScript: h("0e"), settings: suSettings({ pools: "any", maxSlippageBps: 300n, maxProtocolFee: 2_000_000n, maxOrderTtlMs: 600_000n }) };
    const config2 = { ...config, apps: [app] };
    const leg = { order: { ...suOrder, pot: h("bb") }, value: { lovelace: 100n }, pool: pool2, poolValue: { lovelace: 10n ** 12n, [h("5e") + "544f"]: 10n ** 12n } };
    const base = { config: config2, adapter: h("ad"), orderScript: h("0e"), vault: receiver, upper: 1n, orders: [leg], pot: h("bb") };
    expect(placeProblems({ ...base, allowance: { ...al, apps: ["sundae"] } } as never).join()).toMatch(/no limit for the token/);
    expect(placeProblems({ ...base, allowance: { ...al, apps: ["sundae"], caps: [...al.caps, { policy: h("5e"), name: "544f", windowCap: 5n, txCap: 1n }], spent: [0n, 0n] } } as never).join()).not.toMatch(/no limit for the token/);
  });
});

describe("what a tx actually spent", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reference and collateral inputs aren't inputs: nothing can claim an order by merely reading it", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ inputs: [
      { tx_hash: "aa", output_index: 0, amount: [], address: "order" },
      { tx_hash: "bb", output_index: 1, amount: [], address: "order", reference: true },
      { tx_hash: "cc", output_index: 2, amount: [], address: "agent", collateral: true },
    ] })));
    expect((await blockfrostQuery("https://x", "p").txInputs("t"))!.map((i) => i.txHash)).toEqual(["aa"]);
  });
});

describe("one refund, one destination", () => {
  it("expired orders come back grouped by the first order's destination and datum", async () => {
    const adapter = sundaeAdapter("Custom").hash;
    const vaultAddr = fromPlutusAddress("Custom", receiver);
    const o = (pot?: string) => ({ ...suOrder, owner: { ...suOrder.owner, adapter }, deadline: 1n, ...(pot ? { pot } : {}) });
    const utxo = (i: number, d: string) => ({ txHash: "ab".repeat(32), outputIndex: i, address: sundaeNetwork("Custom").orderAddress, assets: { lovelace: 5n }, datum: d });
    const lucid = {
      config: () => ({ network: "Custom" }),
      utxosAt: async () => [utxo(0, suToData(o())), utxo(1, suToData(o(h("bb")))), utxo(2, suToData(o())), utxo(3, suToData(o(h("cc"))))],
      unixTimeToSlot: (x: number) => x,
      slotToUnixTime: (x: number) => x,
    };
    const due = await expiredOrders(lucid as never, vaultAddr, 100);
    expect(due.map((u) => u.outputIndex)).toEqual([0, 2]);
  });
});

describe("what the owners can take back", () => {
  const vault = { hash: h("0a"), address: "addr_vault" } as never;
  const utxo = (i: number, o: Partial<UTxO>) => ({ txHash: "ab".repeat(32), outputIndex: i, address: "addr_vault", assets: { lovelace: 2n }, ...o }) as UTxO;
  it("finds pots naming any budget inline, and by hash only when the name is known", () => {
    const pots = potsAt([
      utxo(0, { datum: potToData(h("bb")) }),
      utxo(1, { datumHash: potDatumHash(h("cc")) }),
      utxo(2, { datumHash: potDatumHash(h("dd")) }),
      utxo(3, { datum: Data.to(new Constr(0, [])) }),
      utxo(4, { datum: potToData(h("bb")), assets: { lovelace: 2n, [h("0a") + "00"]: 1n } }),
    ], vault, [h("cc")]);
    expect(pots.map((p) => [p.utxo.outputIndex, p.allowance])).toEqual([[0, h("bb")], [1, h("cc")]]);
  });
});
