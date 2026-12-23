import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readConfig } from "../../src/core/chain.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import { decodeHeader, encodeHeader, paywall, type PaymentPayload, type PaymentRequired } from "../../src/core/x402.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { sessionFromParts, type AgentSession } from "../../src/node/session.js";
import { fetchPaid, signPayment } from "../../src/node/x402.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";

const HOUR = 3_600_000n;
let w: Awaited<ReturnType<typeof emulatorWorld>>;
let s: AgentSession;
let served = 0;

const sellerFetch = (wall: ReturnType<typeof paywall>): typeof fetch => async (url, init) =>
  wall.handle(new Request(String(url), init), () => {
    served++;
    return Response.json({ price: 0.42 });
  });

const paymentsTo = async (address: string, lovelace: bigint) => (await w.lucid.utxosAt(address)).filter((u) => u.assets.lovelace === lovelace).length;

beforeAll(async () => {
  w = await emulatorWorld();
  const { lucid, emulator } = w;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh, w.c.pkh], threshold: 2n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 120_000n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, created.vault, await readConfig(lucid, created.vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 20n * ADA }],
    periodMs: 86_400_000n, windowStart: now - HOUR, expiresAt: now + 30n * 86_400_000n, maxFee: 1_500_000n, fund: { lovelace: 60n * ADA }, apps: [],
  }, [w.a.pkh, w.b.pkh]);
  await signAndSubmit(lucid, emulator, g.tx, [w.a, w.b]);
  emulator.awaitBlock(10);
  const q: ChainQuery = { txExists: async () => false, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => emulator.now(), txMetadata: async () => undefined };
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  s = sessionFromParts({ lucid, vault: created.vault, unit: g.unit, home: mkdtempSync(join(tmpdir(), "gendo-x402-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey) });
});

describe("x402 (emulator)", () => {
  it("an agent pays an approved seller from its budget and gets the resource", async () => {
    const wall = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 1_310_000n });
    const r = await fetchPaid(s, "https://api.test/price", {}, { intent_id: "CALL-1", purpose: "price feed", max_ada: 2 }, sellerFetch(wall));
    expect(r).toMatchObject({ status: "paid", tx: expect.stringMatching(/^[0-9a-f]{64}$/), settlement: { success: true } });
    expect(await (r as { response: Response }).response.json()).toEqual({ price: 0.42 });
    expect(await paymentsTo(w.payee.address, 1_310_000n)).toBe(1);
  });

  it("retrying the same call resends the same payment and never pays twice", async () => {
    const wall = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 1_320_000n });
    const p = { intent_id: "CALL-2", purpose: "price feed", max_ada: 2 };
    const first = await fetchPaid(s, "https://api.test/price", {}, p, sellerFetch(wall));
    const again = await fetchPaid(s, "https://api.test/price", {}, p, sellerFetch(wall));
    expect(again).toMatchObject({ status: "paid", tx: (first as { tx: string }).tx });
    expect(await paymentsTo(w.payee.address, 1_320_000n)).toBe(1);
  });

  it("a price over the agent's max is not paid", async () => {
    const wall = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 3n * ADA });
    const r = await fetchPaid(s, "https://api.test/price", {}, { intent_id: "CALL-3", purpose: "x", max_ada: 2 }, sellerFetch(wall));
    expect(r).toMatchObject({ status: "blocked", code: "OVER_MAX_PRICE" });
  });

  it("a seller the owners didn't approve is not paid", async () => {
    const wall = paywall({ lucid: w.lucid, payTo: w.stranger.address, amount: 1n * ADA });
    const r = await fetchPaid(s, "https://api.test/price", {}, { intent_id: "CALL-4", purpose: "x", max_ada: 2 }, sellerFetch(wall));
    expect(r).toMatchObject({ status: "blocked", code: "DESTINATION", to: w.stranger.address, amount_ada: 1 });
  });

  it("a price over the per-payment limit is refused by the limits, whatever the agent's max", async () => {
    const wall = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 25n * ADA });
    const r = await fetchPaid(s, "https://api.test/price", {}, { intent_id: "CALL-5", purpose: "x", max_ada: 100 }, sellerFetch(wall));
    expect(r).toMatchObject({ status: "blocked", code: "TX_CAP" });
  });

  it("the seller serves nothing for a payment built for other terms", async () => {
    const cheap = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 1_330_000n });
    const dear = paywall({ lucid: w.lucid, payTo: w.payee.address, amount: 1_900_000n });
    const required: PaymentRequired = { x402Version: 2, resource: { url: "https://api.test/price" }, accepts: [cheap.requirement] };
    const signed = await signPayment(s, required, { intent_id: "CALL-6", purpose: "x", max_ada: 2 });
    if (signed.status !== "signed") throw new Error(signed.reason);
    const before = served;
    const asIs = await dear.handle(new Request("https://api.test/price", { headers: { "PAYMENT-SIGNATURE": signed.header } }), () => new Response("data"));
    expect(asIs.status).toBe(402);
    const relabelled = decodeHeader<PaymentPayload>(signed.header);
    relabelled.accepted = dear.requirement;
    const forged = await dear.handle(new Request("https://api.test/price", { headers: { "PAYMENT-SIGNATURE": encodeHeader(relabelled) } }), () => new Response("data"));
    expect(forged.status).toBe(402);
    expect(decodeHeader<PaymentRequired>(forged.headers.get("PAYMENT-REQUIRED")!).error).toBe("insufficient_amount");
    expect(served).toBe(before);
  });
});
