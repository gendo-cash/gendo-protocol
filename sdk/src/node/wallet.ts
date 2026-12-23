// What a paying agent is told. To the agent this is a plain wallet: it never sees a policy code, the hold or the
// trusted-payee list.

/**
 * Below this much ADA at the agent's own address it can't post collateral for a payment (the collateral
 * plus a minimum-ADA return output: about 2.05 ADA), so a failed payment is explained by that.
 */
export const FEE_FUNDS_FLOOR = 2_500_000n;

const CODES = ["TX_CAP", "WINDOW_CAP", "DESTINATION", "PAUSED", "EXPIRED", "FEE", "TIME", "MALFORMED", "APP", "SCRIPT_OR_LEDGER", "SIGNER_REFUSED"];
const CODE_RE = new RegExp(`\\b(?:${CODES.join("|")})\\b:?\\s*`, "g");

/** Lovelace as ADA, without trailing zeros (3.5, 10, 0.25). */
export const adaText = (lovelace: bigint) => String(Number(lovelace) / 1e6);

/** One plain sentence for a refused payment. `ctx` fills in the amounts a person would want to know. */
export function plainError(e: { code?: string; message: string }, ctx: { availableLovelace?: bigint; maxPerPaymentLovelace?: bigint }): string {
  switch (e.code) {
    case "WINDOW_CAP":
      return ctx.availableLovelace === undefined ? "more than this wallet can spend right now" : `more than this wallet can spend right now (${adaText(ctx.availableLovelace)} ADA left; get_balance says when more comes)`;
    case "TX_CAP":
      return ctx.maxPerPaymentLovelace === undefined ? "more than this wallet sends at once" : `more than this wallet sends at once (max ${adaText(ctx.maxPerPaymentLovelace)} ADA)`;
    case "PAUSED":
      return "this wallet has been turned off by its owner";
    case "EXPIRED":
      return "this wallet has expired";
    case "DESTINATION":
      return "this wallet only pays regular wallet addresses";
    case "FEE":
      return "not enough funds for the network fee";
    case "TIME":
      return "couldn't send right now; try again in a minute";
    case "SIGNER_REFUSED":
      return "this wallet's signer declined this payment"; // its reasons speak in its rules (list, holds, rates)
  }
  const why = (e.message.split("\n")[0] ?? "").replace(CODE_RE, "").trim().slice(0, 200);
  return `the payment didn't go through: ${why || "unknown reason"}`;
}

/** Why a payment failed when the agent's own address holds too little to post collateral. */
export function feeFundsError(ownLovelace: bigint, address: string): string | undefined {
  if (ownLovelace >= FEE_FUNDS_FLOOR) return undefined;
  return `this wallet needs a few more ADA at its own address to pay (it has ${adaText(ownLovelace)} ADA); ask the owner to send some to ${address}`;
}

/** A batch result as the wallet says it: sent, already sent, or one plain sentence (no code, no next step). */
export function plainBatch(r: { status: string; tx?: string; payments?: number; code?: string; reason?: string; next_step?: string }) {
  if (r.status === "paid") return { status: "sent" as const, tx: r.tx!, payments: r.payments! };
  if (r.status === "already_paid") return { status: "already_sent" as const, tx: r.tx! };
  if (r.status !== "blocked") return r;
  const said: Record<string, string> = {
    BATCH_NEW_PAYEE: "a batch only pays this wallet's regular payees; send to anyone new with pay, one at a time",
    BATCH_SIZE: "a batch takes 1 to 10 payments",
    BATCH_DUPLICATE: "two payments in this batch are for the same thing; remove one",
  };
  return { status: "failed" as const, error: said[r.code ?? ""] ?? plainError({ code: r.code, message: r.reason ?? "" }, {}) };
}

/** A swap result as the wallet says it: a refusal becomes one plain sentence, with no code or next step. */
export function plainSwap<T extends { status: string }>(r: T): T | { status: "failed"; error: string } {
  if (r.status !== "blocked") return r;
  const b = r as unknown as { code?: string; reason?: string };
  return { status: "failed", error: plainError({ code: b.code, message: b.reason ?? "" }, {}).replace(/^the payment didn't/, "the swap didn't") };
}
