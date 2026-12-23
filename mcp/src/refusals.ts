// What the agent tried that its policy refused, sent to the gendo server so the owners see it in the app.
// A refused tx never reaches the chain: without this report, only the agent would know.
import { REPORTED_REFUSALS } from "../../sdk/src/core/refusals.js";

export type RefusalReport = { tool: string; code: string; reason: string; attempt: unknown };

/** The report for one tool result, or undefined when there's nothing for the owners to see. */
export function refusalReport(tool: string, args: Record<string, unknown>, out: unknown): RefusalReport | undefined {
  const r = out as { status?: string; code?: string; reason?: string } | undefined;
  if (r?.status !== "blocked" || !r.code || !REPORTED_REFUSALS.has(r.code)) return undefined;
  const pick = (p: Record<string, unknown>) => ({ to: p.to, amount_ada: p.amount_ada });
  const attempt =
    tool === "pay" ? { payments: [pick(args)] }
    : tool === "pay_batch" ? { payments: (args.payments as Record<string, unknown>[]).map(pick) }
    : tool === "pay_api" ? { payments: [{ to: (out as { to?: unknown }).to, amount_ada: (out as { amount_ada?: unknown }).amount_ada }] }
    : tool === "swap" ? { app: args.app, pool: args.pool, ...(args.amount_ada !== undefined ? { amount_ada: args.amount_ada } : {}) }
    : undefined;
  return attempt ? { tool, code: r.code, reason: r.reason ?? "", attempt } : undefined;
}

/**
 * Fire and forget, with the agent's own token: a report that can't be sent is dropped and never delays an answer.
 * `to` is the environment naming the server (gendo-agent), or a sink that records it directly (the server's own agents).
 */
export function sendRefusal(report: RefusalReport, to: NodeJS.ProcessEnv | ((r: RefusalReport) => void) = process.env, fetchFn: typeof fetch = fetch) {
  if (typeof to === "function") return void to(report);
  const env = to;
  const server = env.GENDO_SERVER;
  const token = env.GENDO_AGENT_TOKEN;
  if (!server || !token) return;
  void fetchFn(`${server.replace(/\/$/, "")}/agent/refusals`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}
