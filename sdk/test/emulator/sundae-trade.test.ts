// Agent trades on SundaeSwap in the Lucid emulator. Every build runs the SundaeSwap adapter
// for real through Lucid's local evaluator (the vault here is the emulator's, see the
// ledger); the pool is a devnet-style fixture (the catalogue's Custom deployment).
import { beforeAll, describe, expect, it } from "vitest";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { SUNDAE_DEVNET_IDENT } from "../../src/core/apps/catalogue.js";
import { sundaeAdapter } from "../../src/core/apps/sundae/adapter.js";
import { orderDatumFromData, type SundaeSettings } from "../../src/core/apps/sundae/data.js";
import { minimumFor, swapTakes } from "../../src/core/apps/sundae/quote.js";
import { buildAgentTrade, ORDER_DEPOSIT } from "../../src/core/apps/sundae/trade.js";
import { readAllowance } from "../../src/core/chain.js";
import { toPlutusAddress } from "../../src/core/address.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, signAndSubmit } from "../helpers.js";
import { ASK_FEE, BID_FEE, HOUR, RESERVE_A, RESERVE_B, SDEV, TEST_UNIT, mintSundaePool, sundaeWorld } from "../sundae-world.js";

let w: Awaited<ReturnType<typeof sundaeWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let unit: string;
const OTHER = "0e7e".repeat(14);
const settings: SundaeSettings = { pools: [SUNDAE_DEVNET_IDENT, OTHER], maxSlippageBps: 300n, maxProtocolFee: 1_500_000n, maxOrderTtlMs: HOUR };
const ctx = () => w.agentCtx();
const ordersAt = async () => (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.datum);

beforeAll(async () => {
  w = await sundaeWorld(settings);
  ({ lucid, emulator, vault, unit } = w);
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  await mintSundaePool(lucid, emulator, w.a, OTHER, "4f54484552", {}, { a: 100_000_000n, b: 300_000_000n });
});

describe("agent trades on SundaeSwap (emulator)", () => {
  it("an honest swap builds through the adapter and lands: the order the chain checks, at Sundae's order address", async () => {
    const before = await readAllowance(lucid, vault, unit);
    const built = await buildAgentTrade({ ...(await ctx()), pool: SUNDAE_DEVNET_IDENT, amountIn: 10n * ADA, aToB: true, intentId: "s-1", purpose: "test swap" });
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    const [o] = await ordersAt();
    const order = orderDatumFromData(o!.datum!)!;
    expect(order.poolIdent).toBe(SUNDAE_DEVNET_IDENT);
    expect(order.owner).toEqual({ adapter: sundaeAdapter("Custom").hash, owners: [w.a.pkh, w.b.pkh, w.c.pkh], threshold: 2n });
    expect(order.destination).toEqual(toPlutusAddress(vault.address));
    expect(order.offer).toEqual({ policy: "", name: "", amount: 10n * ADA });
    expect(order.minReceived).toEqual({ policy: SDEV.deployment.poolPolicy, name: "54455354", amount: minimumFor(swapTakes(10n * ADA, RESERVE_A, RESERVE_B, BID_FEE), 300n) });
    expect(order.maxProtocolFee).toBe(1_500_000n);
    expect(order.agent).toBe(w.agent.pkh);
    expect(order.deadline).toBe(built.validity.upper + 1n + HOUR);
    expect(o!.assets).toEqual({ lovelace: 10n * ADA + 1_500_000n + ORDER_DEPOSIT });
    expect(built.order).toEqual({ minimumReceive: order.minReceived.amount, expiry: order.deadline });
    const after = await readAllowance(lucid, vault, unit);
    expect(after.datum.spent[0]).toBe(before.datum.spent[0]! + o!.assets.lovelace! + built.fee);
  });

  it("three orders in one trade, across two pools, each at its own floor", async () => {
    const n = (await ordersAt()).length;
    const built = await buildAgentTrade({
      ...(await ctx()), pool: SUNDAE_DEVNET_IDENT, amountIn: 1n * ADA, aToB: true, intentId: "s-3", purpose: "three",
      legs: [{ pool: SUNDAE_DEVNET_IDENT, amountIn: 1n * ADA, aToB: true }, { pool: OTHER, amountIn: 2n * ADA, aToB: true }, { pool: SUNDAE_DEVNET_IDENT, amountIn: 3n * ADA, aToB: true }],
    });
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    expect((await ordersAt()).length).toBe(n + 3);
    expect(built.orders.map((o) => o.poolIdent)).toEqual([SUNDAE_DEVNET_IDENT, OTHER, SUNDAE_DEVNET_IDENT]);
    expect(built.orders[1]!.minReceived.name).toBe("4f54484552");
  });

  it("the adapter itself refuses an order one unit under the floor (local script evaluation)", async () => {
    const err = await buildAgentTrade({ ...(await ctx()), pool: SUNDAE_DEVNET_IDENT, amountIn: 1n * ADA, aToB: true, intentId: "s-floor", purpose: "x", skipPreflight: true, tamper: (o) => ({ ...o, minReceived: { ...o.minReceived, amount: o.minReceived.amount - 1n } }) }).then(() => undefined, (e: Error) => e);
    expect(String(err?.message ?? err)).toMatch(/failed script execution Withdraw\[0\]/);
  });

  it("the adapter refuses an order that pays someone other than the vault", async () => {
    const err = await buildAgentTrade({ ...(await ctx()), pool: SUNDAE_DEVNET_IDENT, amountIn: 1n * ADA, aToB: true, intentId: "s-dest", purpose: "x", skipPreflight: true, tamper: (o) => ({ ...o, destination: toPlutusAddress(w.agent.address) }) }).then(() => undefined, (e: Error) => e);
    expect(String(err?.message ?? err)).toMatch(/failed script execution Withdraw\[0\]/);
  });

  it("selling the token side: the order carries the token, at the ask-fee floor", async () => {
    const built = await buildAgentTrade({ ...(await ctx()), pool: SUNDAE_DEVNET_IDENT, amountIn: 100_000n, aToB: false, intentId: "s-sell", purpose: "sell" });
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    const o = (await ordersAt()).find((u) => u.txHash === built.tx.toHash())!;
    expect(o.assets).toEqual({ lovelace: 1_500_000n + ORDER_DEPOSIT, [TEST_UNIT]: 100_000n });
    const order = orderDatumFromData(o.datum!)!;
    expect(order.minReceived).toEqual({ policy: "", name: "", amount: minimumFor(swapTakes(100_000n, RESERVE_B, RESERVE_A, ASK_FEE), 300n) });
  });

  it("preflight refuses a pool the vault doesn't list, and a fourth order", async () => {
    await expect(buildAgentTrade({ ...(await ctx()), pool: "ab".repeat(28), amountIn: 1n * ADA, aToB: true, intentId: "s-x", purpose: "x" })).rejects.toThrow(/pool isn't one the vault allows/);
    const leg = { pool: SUNDAE_DEVNET_IDENT, amountIn: 1n * ADA, aToB: true };
    await expect(buildAgentTrade({ ...(await ctx()), ...leg, legs: [leg, leg, leg, leg], intentId: "s-4", purpose: "x" })).rejects.toThrow(/1 to 3/);
  });
});
