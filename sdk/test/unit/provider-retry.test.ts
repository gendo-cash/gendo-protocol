// Which provider failures a read retries. Lucid reports any non-OK answer to a UTxO read (a rate limit,
// a gateway error) as "Could not fetch UTxOs from Blockfrost. Try again.", hiding the status.
import { describe, expect, it } from "vitest";
import { isTransient, withRetries } from "../../src/core/provider.js";

describe("provider retries", () => {
  it("lucid_fetch_failures_are_transient", () => {
    expect(isTransient(new Error("Could not fetch UTxOs from Blockfrost. Try again."))).toBe(true);
    expect(isTransient(new Error("fetch failed"))).toBe(true);
    expect(isTransient(new Error("insufficient funds"))).toBe(false);
  });

  it("a read that fails that way once is retried", async () => {
    let n = 0;
    const p = withRetries({ async getUtxos() { if (++n === 1) throw new Error("Could not fetch UTxOs from Blockfrost. Try again."); return ["u"]; } }, { baseMs: 1 });
    expect(await p.getUtxos()).toEqual(["u"]);
    expect(n).toBe(2);
  });
});
