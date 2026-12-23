// The agent's swap surface (what the MCP tools call) on SundaeSwap, on a real emulator vault.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ChainQuery } from "../../src/core/idempotency.js";
import { orderDatumFromData } from "../../src/core/apps/sundae/data.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { budget, orderStatusOf, sessionFromParts, swap, type AgentSession } from "../../src/node/session.js";
import { SUNDAE_DEVNET_IDENT } from "../../src/core/apps/catalogue.js";
import { HOUR, SDEV, TEST_UNIT, sundaeWorld } from "../sundae-world.js";

let w: Awaited<ReturnType<typeof sundaeWorld>>;
let s: AgentSession;

beforeAll(async () => {
  w = await sundaeWorld({ pools: [SUNDAE_DEVNET_IDENT], maxSlippageBps: 250n, maxProtocolFee: 1_200_000n, maxOrderTtlMs: HOUR });
  const q: ChainQuery = { txExists: async () => false, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => w.emulator.now(), txMetadata: async () => undefined };
  vi.spyOn(Date, "now").mockImplementation(() => w.emulator.now());
  s = sessionFromParts({ lucid: w.lucid, vault: w.vault, unit: w.unit, home: mkdtempSync(join(tmpdir(), "gendo-sundae-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey) });
});

describe("the agent's swap tools on SundaeSwap (emulator)", () => {
  it("get_budget lists SundaeSwap with the vault's rules", async () => {
    const b = await budget(s);
    expect(b.apps).toEqual([{ app: "sundae", title: "SundaeSwap", pools: ["TEST"], max_slippage_pct: 2.5, max_protocol_fee_ada: 1.2, max_order_lifetime_minutes: 60 }]);
  });

  it("swap places an order on SundaeSwap, by pool label", async () => {
    const r = await swap(s, { app: "sundae", pool: "TEST", amount_ada: 2, intent_id: "SS-1", purpose: "test" });
    expect(r).toMatchObject({ status: "placed", tx: expect.stringMatching(/^[0-9a-f]{64}$/), note: expect.stringMatching(/SundaeSwap/) });
    const placed = (await w.lucid.utxosAt(SDEV.orderAddress)).find((u) => u.txHash === (r as { tx: string }).tx)!;
    expect(orderDatumFromData(placed.datum!)!.offer.amount).toBe(2_000_000n);
  });

  it("sells the pool's token side too", async () => {
    const r = await swap(s, { app: "sundae", pool: SUNDAE_DEVNET_IDENT, asset: { unit: TEST_UNIT, quantity: 1000 }, intent_id: "SS-2", purpose: "test" });
    expect(r).toMatchObject({ status: "placed" });
  });

  it("an unknown pool is blocked with a reason", async () => {
    const r = await swap(s, { app: "sundae", pool: "ab".repeat(28), amount_ada: 1, intent_id: "SS-3", purpose: "x" });
    expect(r).toMatchObject({ status: "blocked", code: "APP" });
  });

  it("order_status says it can't tell without an indexer", async () => {
    expect(await orderStatusOf(s, "aa".repeat(32))).toMatchObject({ status: "unknown" });
  });
});
