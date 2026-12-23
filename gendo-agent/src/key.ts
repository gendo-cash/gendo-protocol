// gendo-agent --key <connection string>: no pairing. The string carries the server, the vault and this
// agent's key; the home keeps only state (the key is never written: it lives in the AI app's config).
// One signed request gets the token once the owner's allowance for this key has landed.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CML, type Connection as Conn } from "../../sdk/src/core/index.js";
import { confirmWords, signMessage, tokenMessage } from "../../sdk/src/core/pairing.js";
import type { Home, State } from "./home.js";
import { updateNote, type Connection } from "./pair.js";
import { AGENT_VERSION } from "./version.js";

/** The home for an agent started from a connection string: one folder per key. */
export function openKeyHome(home: string, c: Conn): Home {
  const pkh = CML.PrivateKey.from_bech32(c.sk).to_public().hash().to_hex();
  const dir = join(home, "key-" + createHash("sha256").update(pkh).digest("hex").slice(0, 16));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, "state.json");
  const h: Home = {
    dir,
    sk: c.sk,
    pkh,
    state: { ...(existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as State) : { code: "" }), server: c.server, vault: c.vault },
    save(next: Partial<State>) {
      h.state = { ...h.state, ...next };
      writeFileSync(statePath, JSON.stringify(h.state, null, 2), { mode: 0o600 });
    },
  };
  return h;
}

/** Ask for this agent's token for `vaultId`: ready once the owner's allowance for this key is on chain. */
export async function keyStep(h: Home, fetchFn: typeof fetch = fetch): Promise<Connection> {
  const vaultId = h.state.vault;
  const words = confirmWords(h.pkh);
  if (!vaultId) return { status: "error", message: "This connection string names no vault." };
  try {
    const ms = Date.now();
    const r = await fetchFn(`${h.state.server.replace(/\/$/, "")}/agent/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ms, vaultId, ...signMessage(h.sk, tokenMessage(ms, vaultId)), version: AGENT_VERSION }),
      signal: AbortSignal.timeout(20_000),
    });
    const b = (await r.json().catch(() => ({}))) as Record<string, string>;
    if (r.status !== 200) return { status: "error", message: b.error ?? `the gendo server answered ${r.status}` };
    const note = updateNote(b.latestVersion, b.minVersion);
    const update = note ? { update: note } : {};
    if (b.status !== "ready" || !b.token || !b.unit)
      return { status: "confirmed", words, message: `Waiting for the owner to fund this wallet (${words}).`, ...update };
    h.save({ ready: { vaultId, unit: b.unit, token: b.token } });
    return { status: "ready", words, message: `Connected (${words}). Ready to pay.`, ...update };
  } catch (e) {
    return { status: "error", message: `Can't reach the gendo server (${(e as Error).message}).` };
  }
}
