// gendo-agent --key: no pairing. The home holds only state (the key stays in the connection string),
// and one signed request gets the token once the owner's allowance for this key has landed.
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CML, generatePrivateKey } from "../../sdk/src/core/index.js";
import { tokenMessage, verifyMessage } from "../../sdk/src/core/pairing.js";
import { keyStep, openKeyHome } from "../src/key.js";

const vaultId = `gendo:custom:${"aa".repeat(32)}#0`;

describe("key mode", () => {
  it("key_mode_opens_a_session", async () => {
    const sk = generatePrivateKey();
    const pkh = CML.PrivateKey.from_bech32(sk).to_public().hash().to_hex();
    const home = mkdtempSync(join(tmpdir(), "gendo-key-"));
    const h = openKeyHome(home, { server: "https://srv.test", vault: vaultId, sk });
    expect(h.pkh).toBe(pkh);
    expect(readdirSync(h.dir).some((f) => f.endsWith(".sk"))).toBe(false); // the key is never written
    let landed = false;
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url, body });
      expect(verifyMessage(body.publicKey as string, tokenMessage(body.ms as number, body.vaultId as string), body.signature as string)).toBe(pkh);
      return Response.json(landed ? { status: "ready", unit: "u".repeat(10), token: "gnd_" + "1".repeat(64) } : { status: "waiting" });
    }) as typeof fetch;
    expect((await keyStep(h, fakeFetch)).status).toBe("confirmed");
    expect(h.state.ready).toBeUndefined();
    landed = true;
    const c = await keyStep(h, fakeFetch);
    expect(c).toMatchObject({ status: "ready" });
    expect(h.state.ready).toEqual({ vaultId, unit: "u".repeat(10), token: "gnd_" + "1".repeat(64) });
    expect(seen.every((x) => x.url === "https://srv.test/agent/token" && x.body.vaultId === vaultId)).toBe(true);
    // The same string later finds the same home and its token.
    expect(openKeyHome(home, { server: "https://srv.test", vault: vaultId, sk }).state.ready?.token).toBe("gnd_" + "1".repeat(64));
    expect(existsSync(join(h.dir, "state.json"))).toBe(true);
  });
});
