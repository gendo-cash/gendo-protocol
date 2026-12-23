import { describe, expect, it } from "vitest";
import { minswapAdapter } from "../../src/core/apps/minswap/adapter.js";
import { appByAdapter, appModule, catalogueAppScripts, registeredApps } from "../../src/core/apps/registry.js";
import { sundaeAdapter } from "../../src/core/apps/sundae/adapter.js";
import { orderDatumToData } from "../../src/core/apps/sundae/data.js";

describe("apps registry", () => {
  it("resolves Minswap by name to the same adapter the Minswap module builds", () => {
    expect(appModule("minswap")?.adapter("Preprod").hash).toBe(minswapAdapter("Preprod").hash);
    expect(registeredApps().map((a) => a.name)).toEqual(["minswap", "sundae"]);
  });

  it("returns undefined for a name nobody registered", () => {
    expect(appModule("nope")).toBeUndefined();
  });

  it("finds an app by its adapter hash on a network", () => {
    expect(appByAdapter("Preprod", minswapAdapter("Preprod").hash)?.name).toBe("minswap");
    expect(appByAdapter("Preprod", "00".repeat(28))).toBeUndefined();
  });

  it("resolves SundaeSwap by name and by adapter hash", () => {
    expect(appModule("sundae")?.adapter("Preprod").hash).toBe(sundaeAdapter("Preprod").hash);
    expect(appByAdapter("Custom", sundaeAdapter("Custom").hash)?.name).toBe("sundae");
    expect(appModule("sundae")?.orderAddress("Preprod")).toMatch(/^addr_test1w/);
  });

  it("reads a SundaeSwap order's pool and the units it sells and buys off its datum", () => {
    const token = { policy: "7c".repeat(28), name: "4e" };
    const datum = orderDatumToData({
      poolIdent: "1d".repeat(28), owner: { adapter: "ad".repeat(28), owners: ["a1".repeat(28)], threshold: 1n }, maxProtocolFee: 1n,
      destination: { payment: { type: "Script", hash: "0a".repeat(28) }, stake: null },
      offer: { ...token, amount: 5n }, minReceived: { policy: "", name: "", amount: 9n }, deadline: 1n, agent: "e5".repeat(28),
    });
    expect(appModule("sundae")!.orderFromData(datum)).toEqual({ poolId: "1d".repeat(28), aToB: false, minimumReceive: 9n, sells: token.policy + token.name, buys: "lovelace" });
    expect(appModule("minswap")!.orderFromData(datum)).toBeNull();
    expect(appModule("sundae")!.orderFromData("00")).toBeNull();
  });

  it("lists every registered app's catalogue scripts, for the co-signer's check", () => {
    expect(catalogueAppScripts("Preprod")).toEqual({
      minswap: { adapter: minswapAdapter("Preprod").hash, orderScript: "da9525463841173ad1230b1d5a1b5d0a3116bbdeb4412327148a1b7a" },
      sundae: { adapter: sundaeAdapter("Preprod").hash, orderScript: "a989aa2fe6e3866688631162d8ccc830d39ce38b3f11acd3880c165f" },
    });
    expect(catalogueAppScripts("Mainnet")).toEqual({});
  });
});
