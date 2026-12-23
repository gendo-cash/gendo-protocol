// Settling the agent's own payments: every `every` ms, once it has a session, release its matured holds
// (each pays its own release; the agent only posts collateral). A failed run is tried again next time;
// payments it can't settle for want of collateral become a warning the agent passes on.
import { releaseMatured, type AbsorbRun, type AgentSession, type ReleaseRun } from "../../sdk/src/node/session.js";

export function startReleaser(
  session: () => AgentSession | undefined,
  every = 30_000,
  run: (s: AgentSession) => Promise<ReleaseRun> = releaseMatured,
  /** Sees every failed run (gendo-agent renews a token the server stopped taking). */
  onError?: (e: unknown) => void,
  /** Takes back what the agent's own orders earned (missions on a budget that reinvests). */
  absorb?: (s: AgentSession) => Promise<AbsorbRun>,
) {
  let warning: string | undefined;
  let busy = false;
  const tick = async () => {
    const s = session();
    if (!s || busy) return;
    busy = true;
    try {
      const r = await run(s);
      const stuck = r.skipped.filter((x) => x.why === "no_collateral").length;
      const absorbed = await absorb?.(s);
      const noFunds = absorbed?.why === "no_collateral";
      warning = stuck ? `${stuck} payment${stuck === 1 ? "" : "s"} can't settle yet: ask the owner to send a few ADA to this wallet's own address` : noFunds ? "what your missions earned can't come back yet: ask the owner to send a few ADA to this wallet's own address" : undefined;
    } catch (e) {
      console.error(`release run failed: ${(e as Error).message.split("\n")[0]}`);
      onError?.(e);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), every);
  timer.unref?.();
  return { stop: () => clearInterval(timer), warning: () => warning };
}
