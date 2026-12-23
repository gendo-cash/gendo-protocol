// The releaser: every 30 s, once the agent has a session, it releases its own matured holds. A failed
// run never stops it, and fee funds too low to settle are kept as a warning for the next tool result.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ReleaseRun } from "../../sdk/src/node/session.js";
import { startReleaser } from "../src/releaser.js";

afterEach(() => vi.useRealTimers());

describe("the releaser", () => {
  it("releaser_runs_on_its_interval", async () => {
    vi.useFakeTimers();
    let session: AgentSession | undefined;
    const runs: number[] = [];
    let n = 0;
    const run = async (): Promise<ReleaseRun> => {
      runs.push(++n);
      if (n === 2) throw new Error("provider down");
      return n === 3 ? { released: [], skipped: [{ intentId: "X", why: "no_collateral" }] } : { released: [], skipped: [] };
    };
    const r = startReleaser(() => session, 30_000, run);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toEqual([]); // no session yet: nothing to release
    session = {} as AgentSession;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(runs).toEqual([1, 2, 3]); // the failed run didn't stop it
    expect(r.warning()).toMatch(/can't settle yet/);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.warning()).toBeUndefined(); // cleared once a run has nothing it couldn't afford
    r.stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(runs).toHaveLength(4);
  });

  it("releaser_absorbs_after_releasing_and_warns_when_it_cant", async () => {
    vi.useFakeTimers();
    let absorbs = 0;
    const session = {} as AgentSession;
    const releaser = startReleaser(() => session, 1000, async () => ({ released: [], skipped: [] }), undefined, async () => (absorbs++, { absorbed: 0, why: "no_collateral" as const }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(absorbs).toBe(1);
    expect(releaser.warning()).toMatch(/can't come back/);
    releaser.stop();
  });

  it("releaser_reports_a_rejected_token: the agent can renew it instead of failing quietly forever", async () => {
    vi.useFakeTimers();
    const errors: string[] = [];
    const run = async (): Promise<ReleaseRun> => {
      throw new Error("the gendo server doesn't recognize this agent's token");
    };
    const r = startReleaser(() => ({}) as AgentSession, 30_000, run, (e) => errors.push((e as Error).message));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errors).toEqual(["the gendo server doesn't recognize this agent's token"]);
    r.stop();
  });
});
