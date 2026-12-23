// Where an over-limit request goes: the gendo server named in the environment (gendo-agent), or an inbox the caller passes.
import { describe, expect, it } from "vitest";
import { inboxFromEnv } from "../../src/node/session.js";

const req = { cbor: "84a0", agentWitness: "a0", intentId: "INV-1", purpose: "p", reason: "r" };

describe("inboxFromEnv", () => {
  it("is undefined without a server and a token", () => {
    expect(inboxFromEnv({})).toBeUndefined();
    expect(inboxFromEnv({ GENDO_SERVER: "https://x" })).toBeUndefined();
  });
  it("posts the request to the server's inbox with the agent's token", async () => {
    const calls: [string, RequestInit][] = [];
    const fake = (async (u: string, init: RequestInit) => (calls.push([u, init]), Response.json({ id: "req-1" }))) as unknown as typeof fetch;
    const inbox = inboxFromEnv({ GENDO_SERVER: "https://x/", GENDO_AGENT_TOKEN: "gnd_t" }, fake)!;
    expect(await inbox(req)).toEqual({ id: "req-1" });
    expect(calls[0]![0]).toBe("https://x/requests");
    expect(calls[0]![1].headers).toMatchObject({ authorization: "Bearer gnd_t" });
    expect(JSON.parse(calls[0]![1].body as string)).toEqual(req);
  });
  it("turns a refusal into its error, or the status when it gives none", async () => {
    const env = { GENDO_SERVER: "https://x", GENDO_AGENT_TOKEN: "gnd_t" };
    expect(await inboxFromEnv(env, (async () => Response.json({ error: "too many open requests" }, { status: 429 })) as unknown as typeof fetch)!(req)).toEqual({ error: "too many open requests" });
    expect(await inboxFromEnv(env, (async () => new Response("", { status: 502 })) as unknown as typeof fetch)!(req)).toEqual({ error: "server answered 502" });
  });
});
