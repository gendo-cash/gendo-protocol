#!/usr/bin/env node
// gendo-agent: what an AI app starts to give its model a gendo budget. Paired once with a code from
// the gendo app; the key is made on this machine and never leaves it.
//
//   gendo-agent --pair GENDO-XXXX-XXXX [--server https://app.gendo.cash] [--home ~/.gendo/agents] [--advanced]
//   gendo-agent --key gendo1_...        (or GENDO_KEY: a connection string from the gendo app; no pairing)
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { blockfrostQuery, confirmWords, makeVault, parseConnection, parseVaultId, readAllowance } from "../../sdk/src/core/index.js";
import { absorbOwn, isTokenRejection, sessionFromParts, type AgentSession } from "../../sdk/src/node/session.js";
import { McpServer, StdioServerTransport } from "../../mcp/src/runtime.js";
import { WALLET_INSTRUCTIONS, registerTools } from "../../mcp/src/tools.js";
import { openChain } from "./chain.js";
import { openHome, type Home } from "./home.js";
import { keyStep, openKeyHome } from "./key.js";
import { step, type Connection } from "./pair.js";
import { pairedSigner } from "./signer.js";
import { startReleaser } from "./releaser.js";
import { AGENT_VERSION } from "./version.js";

console.log = (...a: unknown[]) => console.error(...a); // stdout carries the protocol

const { values: v } = parseArgs({ options: { pair: { type: "string" }, key: { type: "string" }, server: { type: "string" }, home: { type: "string" }, advanced: { type: "boolean" } } });
const code = v.pair ?? process.env.GENDO_PAIRING_CODE;
const keyString = v.key ?? process.env.GENDO_KEY;
if (!code?.trim() && !keyString?.trim()) {
  console.error("gendo-agent needs a connection string (--key gendo1_...) or a pairing code (--pair GENDO-XXXX-XXXX), from Run it yourself in the gendo app");
  process.exit(2);
}
const homeDir = v.home ?? join(homedir(), ".gendo", "agents");
let keyMode = false;
let h: Home;
if (keyString?.trim()) {
  try {
    h = openKeyHome(homeDir, parseConnection(keyString));
    keyMode = true;
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
} else h = openHome(homeDir, code!, v.server ?? process.env.GENDO_SERVER ?? "https://app.gendo.cash");
/** One step towards a token: the pairing's, or (key mode) a signed token request. */
const advance = (wantToken: boolean) => (keyMode ? keyStep(h, fetch) : step(h, fetch, { wantToken }));

let conn: Connection = { status: "unknown", message: "Connecting to gendo…" };
let session: AgentSession | undefined;
let needToken = false;
let update: string | undefined; // set from the server's latest and minimum versions
let opening: Promise<void> | undefined;

/** Move the pairing along; once the budget has landed, open the session (once, reusing the stored token). */
async function refresh() {
  if (session) return;
  if (!h.state.ready?.token || needToken) {
    conn = await advance(needToken);
    update = conn.update;
    if (conn.status !== "ready") return;
    needToken = false;
  }
  const { vaultId, unit, token } = h.state.ready!;
  const id = parseVaultId(vaultId);
  const lucid = await openChain(h.state.server, id.network as "Preprod" | "Custom", token);
  const vault = makeVault(id.network, id.seed);
  const q = blockfrostQuery(`${h.state.server.replace(/\/$/, "")}/chain`, token);
  const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: lucid.slotToUnixTime(1) - lucid.slotToUnixTime(0) };
  // Its rules are read from the allowance for every payment (owners' edits apply at once), and the chain
  // is asked about an earlier tx for the same intent (a payment that never landed can be built again).
  const signer = pairedSigner({
    privateKey: h.sk, unit, vault, network: id.network, slot, chain: q, statePath: join(h.dir, "signer.json"),
    readDatum: async () => (await readAllowance(lucid, vault, unit)).datum,
    // Its own releases: the signer checks every input as the chain holds it.
    resolveInputs: async (refs) =>
      (await lucid.utxosByOutRef(refs)).map((u) => ({ ref: `${u.txHash}#${u.outputIndex}`, address: u.address, datum: u.datum ?? null, assets: u.assets, ...(u.datumHash ? { datumHash: u.datumHash } : {}) })),
  });
  // request_approval sends escalations to the owners' inbox with these.
  process.env.GENDO_SERVER = h.state.server;
  process.env.GENDO_AGENT_TOKEN = token;
  session = sessionFromParts({ lucid, vault, unit, home: h.dir, q, sign: (cbor) => signer.sign(cbor), ...(id.refScript ? { refScript: id.refScript } : {}) });
  conn = { status: "ready", words: confirmWords(h.pkh), message: `Connected (${confirmWords(h.pkh)}). Ready to pay within its budget.`, ...(update ? { update } : {}) };
}
const tick = () => (opening ??= refresh().catch((e) => void (conn = { status: "error", message: (e as Error).message })).finally(() => (opening = undefined)));
/** The server stopped taking our token (an owner issued a new one): ask for a fresh one with a signed request. */
const onResult = (r: unknown) => {
  const x = r as { status?: string; reason?: string; code?: string; error?: string };
  if (["blocked", "failed", "unavailable"].includes(x.status ?? "") && /not allowed|bad agent token|doesn't recognize this agent's token|\b401\b/i.test(`${x.reason ?? ""} ${x.code ?? ""} ${x.error ?? ""}`)) {
    session = undefined;
    needToken = true;
  }
};

const server = new McpServer(
  { name: "gendo", version: AGENT_VERSION },
  {
    instructions: `${WALLET_INSTRUCTIONS} If a tool says you're not ready, call connection_status and tell the user what it says.`,
  },
);
server.registerTool(
  "connection_status",
  {
    title: "Gendo connection",
    description: "Whether this agent is paired with a gendo vault and has a budget yet, with the three confirm words the owners check.",
    annotations: { readOnlyHint: true },
  },
  async () => {
    await tick();
    return { content: [{ type: "text" as const, text: JSON.stringify(conn, null, 2) }] };
  },
);
// Settles its own payments every 30 s (each hold pays its own release; the agent only posts collateral). A release the server refuses
// for its token means the token was replaced: ask for a new one, as a payment would.
const releaser = startReleaser(() => session, 30_000, undefined, (e) => {
  if (isTokenRejection(String((e as Error)?.message ?? e))) {
    session = undefined;
    needToken = true;
  }
}, absorbOwn);
registerTools(
  server,
  async () => {
    await tick();
    return session ?? { notReady: conn.message };
  },
  onResult,
  () => [update, releaser.warning()].filter(Boolean).join(" ") || undefined,
  { advanced: !!v.advanced },
);

await server.connect(new StdioServerTransport());
void tick();
setInterval(() => void (session || tick()), 15_000).unref();
// Once connected, ask about new versions a few times a day (a signed status request, no new token). In key
// mode every token request issues a new token, which would cut this session off: it hears of updates only
// when it asks for a token.
setInterval(() => {
  if (!session || keyMode) return;
  void step(h, fetch).then((c) => {
    update = c.update;
    if (conn.status === "ready") conn = { ...conn, ...(update ? { update } : { update: undefined }) };
  }).catch(() => undefined);
}, 6 * 3_600_000).unref();
console.error(`gendo-agent running (key ${h.pkh.slice(0, 8)}…, ${h.state.server})`);
