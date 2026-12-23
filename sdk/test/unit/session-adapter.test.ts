// A session looks the Minswap adapter's reference script up once: scanning the shared holder
// fetches every script parked there, and doing that on every swap strains the provider.
import { describe, expect, it } from "vitest";
import type { LucidEvolution, UTxO } from "@lucid-evolution/lucid";
import { minswapAdapter } from "../../src/core/apps/minswap/adapter.js";
import { refHolderAddress } from "../../src/core/vault.js";
import { sessionAdapterRef, type AgentSession } from "../../src/node/session.js";

function fakeSession(found: boolean) {
  let scans = 0;
  const ref: UTxO = { txHash: "aa".repeat(32), outputIndex: 0, address: refHolderAddress("Custom"), assets: { lovelace: 20_000_000n }, scriptRef: minswapAdapter("Custom").script };
  const lucid = { utxosAt: async () => (scans++, found ? [ref] : []) } as unknown as LucidEvolution;
  return { s: { lucid } as AgentSession, ref, scans: () => scans };
}

describe("sessionAdapterRef", () => {
  it("scans the holder once per session", async () => {
    const f = fakeSession(true);
    expect(await sessionAdapterRef(f.s, "Custom")).toBe(f.ref);
    expect(await sessionAdapterRef(f.s, "Custom")).toBe(f.ref);
    expect(f.scans()).toBe(1);
  });

  it("looks again while none is parked (it may be published later)", async () => {
    const f = fakeSession(false);
    expect(await sessionAdapterRef(f.s, "Custom")).toBeUndefined();
    expect(await sessionAdapterRef(f.s, "Custom")).toBeUndefined();
    expect(f.scans()).toBe(2);
  });
});
