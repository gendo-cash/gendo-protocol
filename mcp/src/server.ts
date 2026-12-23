// gendo MCP server: the paying agent's front door, a plain wallet (balance, pay, payment status, swaps).
// It holds no key (payments are signed by the signer daemon) and exposes no owner operation, so an agent
// connected to it can't raise its own limits. Held payments are released with `vault agent release`.
//
//   mcp/gendo-mcp --allowance <unit> --signer-socket <path>
//   env: VAULT_HOME (joined with `vault join <id>`), VAULT_NETWORK, BLOCKFROST_PROJECT_ID,
//        GENDO_ADVANCED=1 (also get_budget and request_approval)
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openSession } from "../../sdk/src/node/session.js";
import { WALLET_INSTRUCTIONS, registerTools } from "./tools.js";

// stdout carries the protocol; anything else printed there would corrupt it.
console.log = (...a: unknown[]) => console.error(...a);

const { values: v } = parseArgs({ options: { allowance: { type: "string" }, "signer-socket": { type: "string" } } });
const need = (x: string | undefined, flag: string) => x ?? (console.error(`${flag} is required`), process.exit(2));

const s = await openSession({
  home: resolve(process.env.VAULT_HOME ?? ".vault"),
  unit: need(v.allowance, "--allowance"),
  signerSocket: need(v["signer-socket"], "--signer-socket"),
});

const server = new McpServer(
  { name: "gendo", version: "0.1.0" },
  { instructions: WALLET_INSTRUCTIONS },
);

registerTools(server, async () => s, undefined, undefined, { advanced: process.env.GENDO_ADVANCED === "1" });

await server.connect(new StdioServerTransport());
console.error(`gendo MCP server ready (allowance ${s.unit.slice(0, 12)}…, vault ${s.vault.address})`);
