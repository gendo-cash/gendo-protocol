// While no payment is due, the releaser asks the chain only for its tip: it runs every 30 s and shares
// the agent's read budget with everything the agent does.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HeldLog } from "../../src/node/held-log.js";
import { releaseMatured, type AgentSession } from "../../src/node/session.js";

describe("releaseMatured's reads", () => {
  it("nothing_due_reads_only_the_tip", async () => {
    const held = new HeldLog(join(mkdtempSync(join(tmpdir(), "gendo-reads-")), "held.jsonl"));
    held.add({ intentId: "LATER", tx: "aa".repeat(32), outputIndex: 0, payee: "addr_test1x", settlesAt: 2_000_000, state: "pending" });
    const reads: string[] = [];
    const count = (name: string) => async () => {
      reads.push(name);
      return [];
    };
    const s = {
      held,
      lock: <T>(f: () => Promise<T>) => f(),
      q: { tipMs: async () => (reads.push("tip"), 1_000_000) },
      lucid: { utxosAt: count("utxosAt"), utxosAtWithUnit: count("utxosAtWithUnit"), utxosByOutRef: count("utxosByOutRef") },
      vault: { address: "addr_test1wvault", hash: "00".repeat(28) },
      unit: "00".repeat(56),
    } as unknown as AgentSession;
    expect(await releaseMatured(s)).toEqual({ released: [], skipped: [{ intentId: "LATER", why: "not_yet" }] });
    expect(reads).toEqual(["tip"]);
  });
});
