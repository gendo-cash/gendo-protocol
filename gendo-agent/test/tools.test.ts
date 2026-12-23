// The agent's tools as an MCP client sees them: a plain wallet by default, the policy-shaped tools
// only on request. Nothing it reads names a limit, a hold or a payee list.
import { describe, expect, it } from "vitest";
import { Client } from "../../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { McpServer } from "../../mcp/src/runtime.js";
import { WALLET_INSTRUCTIONS, registerTools } from "../../mcp/src/tools.js";
import type { AgentSession } from "../../sdk/src/node/session.js";

async function toolsOf(opts?: { advanced?: boolean }) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, async () => ({ notReady: "not yet" }), undefined, undefined, opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}
const POLICY = /TX_CAP|WINDOW_CAP|DESTINATION|PAUSED|\blimit|approv|payee list|allowlist|\bhold|get_budget|request_approval/i;

describe("the agent's tools", () => {
  it("default_tools_are_wallet_shaped", async () => {
    const tools = await toolsOf();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_balance", "order_status", "pay", "pay_api", "pay_batch", "payment_status", "swap"]);
    for (const t of tools.filter((x) => ["get_balance", "pay", "pay_batch", "payment_status"].includes(x.name))) expect(JSON.stringify(t), t.name).not.toMatch(POLICY);
    expect(WALLET_INSTRUCTIONS).not.toMatch(POLICY);
  });

  it("advanced_adds_budget_and_approval", async () => {
    const names = (await toolsOf({ advanced: true })).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_balance", "pay", "payment_status", "get_budget", "request_approval"]));
  });

  it("a_failed_read_is_a_plain_answer: the network failing never reaches the agent as an exception", async () => {
    const fail = async () => {
      throw new Error("Could not fetch UTxOs from Blockfrost. Try again.");
    };
    const broken = { vault: { address: "addr_test1wvault", hash: "00".repeat(28) }, unit: "00".repeat(56), lucid: { utxosAtWithUnit: fail, utxosAt: fail, utxosByOutRef: fail, config: () => ({ network: "Custom" }) }, q: { tipMs: fail }, held: { all: () => [], byIntent: () => undefined }, journal: { get: () => undefined }, lock: <T>(f: () => Promise<T>) => f() } as unknown as AgentSession;
    const seen: unknown[] = [];
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, async () => broken, (r) => seen.push(r));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "get_balance", arguments: {} });
    const out = JSON.parse((r.content as { text: string }[])[0]!.text);
    expect(out).toEqual({ status: "unavailable", message: "couldn't reach the network right now; try again shortly" });
    expect(JSON.stringify(seen)).toMatch(/Could not fetch/); // the raw reason stays with the host (token checks)
    await client.close();
  });
});
