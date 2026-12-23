// The agent's record of its held payments survives a write cut short (a crash mid-line).
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HeldLog } from "../../src/node/held-log.js";

describe("HeldLog", () => {
  it("torn_line_is_skipped: a partial last line doesn't take the record down", () => {
    const path = join(mkdtempSync(join(tmpdir(), "gendo-heldlog-")), "held.jsonl");
    const log = new HeldLog(path);
    log.add({ intentId: "A", tx: "aa".repeat(32), outputIndex: 0, payee: "addr_test1x", settlesAt: 1, state: "pending" });
    appendFileSync(path, '{"intentId":"B","tx":"bb');
    expect(log.all().map((r) => r.intentId)).toEqual(["A"]);
    log.update("A", { state: "settled" }); // appended after the torn line, on its own line
    expect(log.byIntent("A")?.state).toBe("settled");
  });
});
