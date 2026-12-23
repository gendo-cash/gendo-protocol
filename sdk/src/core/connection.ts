// The connection string an agent starts from (`gendo-agent --key <string>`): the server it talks to,
// its vault and its own key, in one token to paste into an AI app's config. It is a secret: whoever holds
// it can spend within the agent's allowance until the owner revokes it.
import { CML } from "@lucid-evolution/lucid";
import { parseVaultId } from "./vault.js";

export type Connection = { server: string; vault: string; sk: string };

const PREFIX = "gendo1_";

// base64url without Buffer: this module also runs in the browser (the app makes these strings).
const toB64url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (b64: string) => {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64.length / 4) * 4, "="));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

export function formatConnection(c: Connection): string {
  return PREFIX + toB64url(JSON.stringify({ v: 1, server: c.server, vault: c.vault, sk: c.sk }));
}

/** Reads a connection string; anything else throws a plain error naming what's wrong. */
export function parseConnection(s: string): Connection {
  const bad = (why: string): never => {
    throw new Error(`not a gendo connection string: ${why}`);
  };
  const t = s.trim();
  if (!t.startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(t.slice(PREFIX.length))) bad("it should start with gendo1_ followed by letters, digits, - and _");
  let x: { v?: unknown; server?: unknown; vault?: unknown; sk?: unknown };
  try {
    x = JSON.parse(fromB64url(t.slice(PREFIX.length)));
  } catch {
    return bad("it doesn't decode");
  }
  if (x.v !== 1) bad("unknown version");
  if (typeof x.server !== "string" || !/^https?:\/\/\S+$/.test(x.server)) bad("no server address");
  if (typeof x.vault !== "string") bad("no vault id");
  try {
    parseVaultId(x.vault as string);
  } catch {
    bad("the vault id doesn't read");
  }
  if (typeof x.sk !== "string") bad("no key");
  try {
    CML.PrivateKey.from_bech32(x.sk as string);
  } catch {
    bad("the key doesn't read");
  }
  return { server: x.server as string, vault: x.vault as string, sk: x.sk as string };
}
