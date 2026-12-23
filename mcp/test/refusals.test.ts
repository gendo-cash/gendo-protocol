// What the agent tried that its policy refused reaches the owners; nothing else does.
import { describe, expect, it } from "vitest";
import { refusalReport, sendRefusal } from "../src/refusals.js";

const blocked = (code: string) => ({ status: "blocked", code, reason: `because ${code}`, next_step: "x" });

describe("refusalReport", () => {
  it("reports a payment to a payee off the list, with what the agent tried", () => {
    expect(refusalReport("pay", { to: "addr_test1qnew", amount_ada: 800, intent_id: "INV-9", purpose: "p" }, blocked("DESTINATION"))).toEqual({
      tool: "pay", code: "DESTINATION", reason: "because DESTINATION", attempt: { payments: [{ to: "addr_test1qnew", amount_ada: 800 }] },
    });
  });
  it("reports a batch and a swap with their own shapes", () => {
    expect(refusalReport("pay_batch", { payments: [{ to: "a", amount_ada: 12, ref: "INV-1" }, { to: "b", amount_ada: 12 }] }, blocked("TX_CAP"))?.attempt).toEqual({
      payments: [{ to: "a", amount_ada: 12 }, { to: "b", amount_ada: 12 }],
    });
    expect(refusalReport("swap", { app: "minswap", pool: "NEWT", amount_ada: 15 }, blocked("APP"))?.attempt).toEqual({ app: "minswap", pool: "NEWT", amount_ada: 15 });
  });
  it("doesn't report a payment that went through, an operational refusal, or a tool that isn't a spend", () => {
    expect(refusalReport("pay", { to: "a", amount_ada: 1 }, { status: "paid", tx: "h" })).toBeUndefined();
    expect(refusalReport("pay", { to: "a", amount_ada: 1 }, blocked("NO_COLLATERAL"))).toBeUndefined();
    expect(refusalReport("request_approval", { to: "a", amount_ada: 1 }, blocked("DESTINATION"))).toBeUndefined();
    expect(refusalReport("pay", { to: "a", amount_ada: 1 }, { status: "not_ready", message: "x" })).toBeUndefined();
  });
});

describe("sendRefusal", () => {
  const report = { tool: "pay", code: "DESTINATION", reason: "r", attempt: {} };
  it("posts to the server with the agent's own token", async () => {
    const calls: [string, RequestInit][] = [];
    sendRefusal(report, { GENDO_SERVER: "https://app.example/", GENDO_AGENT_TOKEN: "gnd_x" }, (async (u: string, init: RequestInit) => (calls.push([u, init]), new Response("{}"))) as unknown as typeof fetch);
    expect(calls[0]![0]).toBe("https://app.example/agent/refusals");
    expect(calls[0]![1].headers).toMatchObject({ authorization: "Bearer gnd_x" });
    expect(JSON.parse(calls[0]![1].body as string)).toEqual(report);
  });
  it("does nothing without a server, and a failed send never throws", async () => {
    let called = false;
    sendRefusal(report, {}, (async () => ((called = true), new Response())) as unknown as typeof fetch);
    expect(called).toBe(false);
    expect(() => sendRefusal(report, { GENDO_SERVER: "s", GENDO_AGENT_TOKEN: "t" }, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).not.toThrow();
  });
  it("hands the report to a sink when given one (the server's own agents), and never fetches", () => {
    const got: unknown[] = [];
    let called = false;
    sendRefusal(report, (r) => void got.push(r), (async () => ((called = true), new Response())) as unknown as typeof fetch);
    expect(got).toEqual([report]);
    expect(called).toBe(false);
  });
});
