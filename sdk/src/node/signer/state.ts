// Durable signer state: rate/budget counters and the intent-id dedupe table.
// Saved atomically (write temp file, rename) BEFORE a witness is released, so a
// crash or restart can never forget a signature it handed out.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Assets } from "@lucid-evolution/lucid";
import { fmt } from "../../core/assets.js";
import type { TxFacts } from "../../core/idempotency.js";

export type IntentRecord = TxFacts & { at: number };

export type SignerState = {
  /** Every asset each signed tx let leave (fee included), for the rolling budgets. */
  signed: { at: number; assets: Assets; input?: string }[];
  /** intent id -> the last tx the signer signed for it */
  intents: Record<string, IntentRecord>;
};

export const emptyState = (): SignerState => ({ signed: [], intents: {} });

/** Where the signer keeps its state: a file (the daemon, gendo-agent) or the server's database (hosted agents). */
export type SignerStateStore = { load(): SignerState; save(s: SignerState, now: number): void };

/** Counters older than the longest window (24 h) are no longer needed. */
export const trimmed = (s: SignerState, now: number): SignerState => ({ ...s, signed: s.signed.filter((x) => x.at > now - 86_400_000) });

export function serializeState(s: SignerState, now: number): string {
  const keep = trimmed(s, now);
  return JSON.stringify({ signed: keep.signed.map((x) => ({ at: x.at, assets: fmt(x.assets), ...(x.input ? { input: x.input } : {}) })), intents: keep.intents });
}

export function parseState(json: string): SignerState {
  const raw = JSON.parse(json);
  return {
    signed: (raw.signed ?? []).map((s: { at: number; assets?: Record<string, string>; lovelace?: string; input?: string }) => ({
      at: s.at,
      ...(s.input ? { input: s.input } : {}),
      // Files written before per-asset budgets recorded lovelace only.
      assets: s.assets
        ? Object.fromEntries(Object.entries(s.assets).map(([u, q]) => [u, BigInt(q)]))
        : { lovelace: BigInt(s.lovelace ?? "0") },
    })),
    intents: raw.intents ?? {},
  };
}

export function loadState(path: string | undefined): SignerState {
  if (!path || !existsSync(path)) return emptyState();
  return parseState(readFileSync(path, "utf8"));
}

export function saveState(path: string | undefined, s: SignerState, now: number) {
  if (!path) return;
  writeFileSync(`${path}.tmp`, serializeState(s, now), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Today's file (none: memory only, for tests). */
export const fileStateStore = (path: string | undefined): SignerStateStore => ({ load: () => loadState(path), save: (s, now) => saveState(path, s, now) });
