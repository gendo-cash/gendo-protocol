// What the agent is told: plain wallet sentences. It never sees a policy code, a hold or a payee list.
import { describe, expect, it } from "vitest";
import { feeFundsError, plainBatch, plainError, plainSwap } from "../../src/node/wallet.js";
import * as wallet from "../../src/node/wallet.js";

const ADA = 1_000_000n;
const CODES = ["TX_CAP", "WINDOW_CAP", "DESTINATION", "PAUSED", "EXPIRED", "FEE", "TIME", "MALFORMED", "APP", "SCRIPT_OR_LEDGER", "SIGNER_REFUSED"];

describe("plainError", () => {
  it("plain_errors_never_name_a_policy", () => {
    const say = (code: string, message = "x") => plainError({ code, message }, { availableLovelace: 3_500_000n, maxPerPaymentLovelace: 10n * ADA });
    expect(say("WINDOW_CAP")).toBe("more than this wallet can spend right now (3.5 ADA left; get_balance says when more comes)");
    expect(say("TX_CAP")).toBe("more than this wallet sends at once (max 10 ADA)");
    expect(say("PAUSED")).toBe("this wallet has been turned off by its owner");
    expect(say("EXPIRED")).toBe("this wallet has expired");
    expect(say("DESTINATION")).toBe("this wallet only pays regular wallet addresses");
    expect(say("FEE")).toBe("not enough funds for the network fee");
    // The signer's own reasons speak in its rules (its list, holds, rates): the agent hears only that it declined.
    expect(say("SIGNER_REFUSED", "signer refused: held payments (to payees off the list) are not allowed by signer policy")).toBe("this wallet's signer declined this payment");
    expect(say("TIME", "too close to a window boundary or expiry; retry after the boundary")).toBe("couldn't send right now; try again in a minute");
    expect(say("SCRIPT_OR_LEDGER", "BadInputsUTxO: something")).toMatch(/^the payment didn't go through: /);
    expect(plainError({ message: "boom" }, {})).toMatch(/^the payment didn't go through: /);
    for (const c of CODES) for (const code of CODES) expect(say(c, `${code} limit hit`)).not.toContain(code);
  });
});

describe("feeFundsError", () => {
  it("fee_funds_error_below_two_and_a_half_ada", () => {
    expect(feeFundsError(1_600_000n, "addr_test1vagent")).toBe("this wallet needs a few more ADA at its own address to pay (it has 1.6 ADA); ask the owner to send some to addr_test1vagent");
    expect(feeFundsError(2_500_000n, "addr_test1vagent")).toBeUndefined();
  });
});

describe("plainSwap", () => {
  it("swap_refusals_are_plain: no code, no next step pointing at tools the agent doesn't have", () => {
    const r = plainSwap({ status: "blocked", code: "WINDOW_CAP", reason: "WINDOW_CAP: lovelace: 1 spent + 2 > window cap 2", next_step: "Wait for period_resets_at (see get_budget), or call request_approval." });
    expect(r).toEqual({ status: "failed", error: "more than this wallet can spend right now" });
    expect(plainSwap({ status: "blocked", code: "APP", reason: "APP: that pool doesn't exist on Minswap", next_step: "x" })).toEqual({ status: "failed", error: "the swap didn't go through: that pool doesn't exist on Minswap" });
    const placed = { status: "placed", tx: "t" };
    expect(plainSwap(placed)).toBe(placed);
  });
});

describe("plainBatch", () => {
  const POLICY = /TX_CAP|WINDOW_CAP|DESTINATION|PAUSED|BATCH_|\blimit|approv|payee list|allowlist|\bhold|get_budget|request_approval/i;
  it("batch_results_speak_like_a_wallet: sent, already sent, or one plain sentence", () => {
    expect(plainBatch({ status: "paid", tx: "t", payments: 3 })).toEqual({ status: "sent", tx: "t", payments: 3 });
    expect(plainBatch({ status: "already_paid", tx: "t" })).toEqual({ status: "already_sent", tx: "t" });
    const say = (code: string, reason = "x") => (plainBatch({ status: "blocked", code, reason, next_step: "y" }) as { error: string }).error;
    expect(say("BATCH_NEW_PAYEE")).toBe("a batch only pays this wallet's regular payees; send to anyone new with pay, one at a time");
    expect(say("BATCH_SIZE")).toBe("a batch takes 1 to 10 payments");
    expect(say("BATCH_DUPLICATE")).toBe("two payments in this batch are for the same thing; remove one");
    expect(say("WINDOW_CAP")).toBe("more than this wallet can spend right now");
    for (const c of ["BATCH_NEW_PAYEE", "BATCH_SIZE", "BATCH_DUPLICATE", "WINDOW_CAP", "TX_CAP", "PAUSED"]) expect(say(c), c).not.toMatch(POLICY);
  });
});

describe("no fee tank", () => {
  it("the wallet has no release floor or fee-funds warning: a hold pays its own release", () => {
    expect(Object.keys(wallet)).not.toContain("feeWarning");
    expect(Object.keys(wallet)).not.toContain("RELEASE_FEE_FLOOR");
    expect(Object.keys(wallet)).not.toContain("LOW_FEE_FUNDS");
  });
});
