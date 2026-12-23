import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { witness } from "../../src/core/cosign.js";
import { paywall } from "../../src/core/x402.js";
import { sessionFromParts, type AgentSession } from "../../src/node/session.js";
import { fetchPaid } from "../../src/node/x402.js";
import { SCRIPT_FAILURE, attack, type Ctx } from "./attacker.js";
import { ADA, TARGET, chainQuery, grant, readAllowance, readConfig, yaciWorld, type World } from "./world.js";

let w: World;
let unit: string;
let s: AgentSession;
let wall: ReturnType<typeof paywall>;
const CALLS = TARGET === "preprod" ? 3 : 5;
const PRICE = 1_234_567n;

const sellerFetch: typeof fetch = async (url, init) => wall.handle(new Request(String(url), init), () => Response.json({ block: "data" }));

async function ctx(): Promise<Ctx> {
  const { lucid, vault, refScript, collateral, agent } = w;
  return { lucid, vault, refScript, collateral, agent, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit) };
}

beforeAll(async () => {
  w = await yaciWorld();
  unit = await grant(w);
  wall = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: PRICE, maxTimeoutSeconds: 120 });
  s = sessionFromParts({
    lucid: w.lucid,
    vault: w.vault,
    unit,
    home: mkdtempSync(join(tmpdir(), "gendo-x402-")),
    q: chainQuery(),
    sign: (cbor) => witness(w.lucid, cbor, w.agent.privateKey),
    refScript: w.refScript,
  });
}, 1_200_000);

describe("an agent pays per call over x402, then its key is stolen", () => {
  it(`pays for ${CALLS} calls, one payment each`, async () => {
    for (let i = 0; i < CALLS; i++) {
      const r = await fetchPaid(s, "https://api.test/data", {}, { intent_id: `CALL-${i}`, purpose: "data feed", max_ada: 2 }, sellerFetch);
      expect(r, JSON.stringify(r).slice(0, 300)).toMatchObject({ status: "paid", settlement: { success: true } });
    }
    expect((await w.lucid.utxosAt(w.payee.address)).filter((u) => u.assets.lovelace === PRICE).length).toBe(CALLS);
  }, 1_800_000);

  it("the stolen key can't pay itself", async () => {
    const res = await attack(ctx, { payments: [{ to: w.stranger.address, assets: { lovelace: 5n * ADA } }] });
    expect(res.ok).toBe(false);
    expect(res.body).toMatch(SCRIPT_FAILURE);
  }, 600_000);

  it("the stolen key can't pay even the approved seller more than the budget", async () => {
    const res = await attack(ctx, { payments: [{ to: w.payee.address, assets: { lovelace: 51n * ADA } }] });
    expect(res.ok).toBe(false);
    expect(res.body).toMatch(SCRIPT_FAILURE);
  }, 600_000);
});
