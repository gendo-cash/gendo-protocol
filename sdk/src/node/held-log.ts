// The agent's own record of the payments it sent through a hold: what payment_status reports and the
// only holds the agent ever releases. Anyone can put a UTxO naming this agent at the vault; a hold
// without a record here was not made by this agent, so it is never released (that would burn fee
// funds on someone else's money) and never reported.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export type HeldRecord = {
  intentId: string;
  tx: string;
  outputIndex: number;
  payee: string;
  /** POSIX ms: when the hold ends and the payment may be released. */
  settlesAt: number;
  state: "pending" | "settled" | "cancelled";
  /** The release this agent submitted, if it did. */
  releasedBy?: string;
};

/** Where a session keeps its held-payment records: a file (gendo-agent) or the server's database. */
export type HeldStore = {
  add(r: HeldRecord): void;
  update(intentId: string, patch: Partial<Omit<HeldRecord, "intentId">>): void;
  all(): HeldRecord[];
  byIntent(intentId: string): HeldRecord | undefined;
};

/** Append-only JSONL: a line is a whole record or a patch to one; reading folds them by intent id. */
export class HeldLog implements HeldStore {
  constructor(private readonly path: string) {}

  private fold(): Map<string, HeldRecord> {
    const out = new Map<string, HeldRecord>();
    if (!existsSync(this.path)) return out;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line) continue;
      let r: Partial<HeldRecord> & { intentId: string };
      try {
        r = JSON.parse(line);
      } catch {
        continue; // a write cut short (a crash mid-line): the rest of the record stands
      }
      const prev = out.get(r.intentId);
      if (prev || r.tx) out.set(r.intentId, { ...(prev as HeldRecord), ...r });
    }
    return out;
  }

  /** One line, on a line of its own even after a write that was cut short. */
  private append(x: object) {
    const text = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
    const torn = text.length > 0 && !text.endsWith("\n");
    appendFileSync(this.path, (torn ? "\n" : "") + JSON.stringify(x) + "\n", { mode: 0o600 });
  }

  add(r: HeldRecord) {
    this.append(r);
  }

  update(intentId: string, patch: Partial<Omit<HeldRecord, "intentId">>) {
    this.append({ intentId, ...patch });
  }

  all(): HeldRecord[] {
    return [...this.fold().values()];
  }

  byIntent(intentId: string): HeldRecord | undefined {
    return this.fold().get(intentId);
  }
}
