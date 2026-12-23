import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Network } from "@lucid-evolution/lucid";
import { buildAgentSpend, isTrusted } from "../core/agent.js";
import { readAllowance, readConfig } from "../core/chain.js";
import { assemble } from "../core/cosign.js";
import { markLanded, txFacts } from "../core/idempotency.js";
import {
  X402_VERSION,
  decodeHeader,
  encodeHeader,
  networkId,
  txToBase64,
  unitOfAsset,
  type PaymentPayload,
  type PaymentRequired,
  type Settlement,
} from "../core/x402.js";
import { NEXT_STEP, agentWalletFor, type AgentSession } from "./session.js";

export type PaidRequest = { intent_id: string; purpose: string; max_ada: number };
type Signed = { header: string; tx: string };

const storePath = (s: AgentSession) => join(s.home, "x402.json");
const readStore = (s: AgentSession): Record<string, Signed> => (existsSync(storePath(s)) ? JSON.parse(readFileSync(storePath(s), "utf8")) : {});
const remember = (s: AgentSession, intentId: string, signed: Signed) => writeFileSync(storePath(s), JSON.stringify({ ...readStore(s), [intentId]: signed }));

const blocked = (code: string, reason: string, next_step: string, attempt?: { to: string; amount_ada: number }) => ({ status: "blocked" as const, code, reason, next_step, ...attempt });

export async function signPayment(s: AgentSession, required: PaymentRequired, p: PaidRequest) {
  return s.lock(async () => {
    const earlier = readStore(s)[p.intent_id];
    if (earlier) return { status: "signed" as const, ...earlier, resent: true };
    const network = networkId(s.lucid.config().network as Network);
    const pick = required.accepts.find((a) => a.scheme === "exact" && a.network === network && !a.extra?.assetTransferMethod);
    if (!pick) return blocked("NO_CARDANO_OPTION", `the seller takes no plain payment on ${network}`, "This API can't be paid from this wallet. Report it.");
    if (unitOfAsset(pick.asset) !== "lovelace") return blocked("UNSUPPORTED_ASSET", `the seller asks for ${pick.asset}`, "Only ADA prices are supported for now. Report it.");
    if (BigInt(pick.amount) > BigInt(Math.round(p.max_ada * 1e6)))
      return blocked("OVER_MAX_PRICE", `the price is ${Number(pick.amount) / 1e6} ADA, over your max of ${p.max_ada} ADA`, "Don't pay it. Report the price.");
    const attempt = { to: pick.payTo, amount_ada: Number(pick.amount) / 1e6 };
    try {
      const allowance = await readAllowance(s.lucid, s.vault, s.unit);
      if (!isTrusted(allowance.datum, pick.payTo))
        return blocked("DESTINATION", "this seller isn't an approved payee", "Only the owners can approve a seller. Report the seller's address.", attempt);
      const w = await agentWalletFor(s, allowance.datum.agent);
      const built = await buildAgentSpend({
        lucid: s.lucid,
        vault: s.vault,
        allowance,
        config: await readConfig(s.lucid, s.vault),
        collateral: w.collateral,
        refScript: w.refScript,
        payments: [{ to: pick.payTo, assets: { lovelace: BigInt(pick.amount) } }],
        intentId: p.intent_id,
        purpose: p.purpose,
        ref: p.intent_id,
        tipMs: (await s.q.tipMs()) ?? undefined,
        validityMs: Math.min(pick.maxTimeoutSeconds * 1000, 10 * 60_000),
      });
      const cbor = built.tx.toCBOR();
      const signedCbor = (await assemble(s.lucid, cbor, [await s.sign(cbor)])).toCBOR();
      const facts = txFacts(s.lucid, signedCbor);
      s.journal.put({ intentId: p.intent_id, allowance: s.unit, tx: facts, status: "pending", at: new Date().toISOString() });
      const payload: PaymentPayload = {
        x402Version: X402_VERSION,
        resource: required.resource,
        accepted: pick,
        payload: { transaction: txToBase64(signedCbor), nonce: `${allowance.utxo.txHash}#${allowance.utxo.outputIndex}` },
      };
      const signed = { header: encodeHeader(payload), tx: facts.hash };
      remember(s, p.intent_id, signed);
      return { status: "signed" as const, ...signed, resent: false };
    } catch (e) {
      const err = e as Error & { code?: string };
      const code = err.code ?? (err.message.startsWith("signer refused:") ? "SIGNER_REFUSED" : "SCRIPT_OR_LEDGER");
      return blocked(code, err.message.split("\n")[0]!.slice(0, 300), NEXT_STEP[code] ?? NEXT_STEP.SCRIPT_OR_LEDGER!, attempt);
    }
  });
}

export async function fetchPaid(s: AgentSession, url: string, init: RequestInit, p: PaidRequest, fetchFn: typeof fetch = fetch) {
  const first = await fetchFn(url, init);
  if (first.status !== 402) return { status: "free" as const, response: first };
  const required = first.headers.get("PAYMENT-REQUIRED");
  if (!required) return blocked("NOT_X402", "the server asked for payment without x402 terms", "This API can't be paid automatically. Report it.");
  const signed = await signPayment(s, decodeHeader<PaymentRequired>(required), p);
  if (signed.status !== "signed") return signed;
  const headers = new Headers(init.headers);
  headers.set("PAYMENT-SIGNATURE", signed.header);
  const response = await fetchFn(url, { ...init, headers });
  const raw = response.headers.get("PAYMENT-RESPONSE");
  const settlement = raw ? decodeHeader<Settlement>(raw) : undefined;
  if (response.ok && settlement?.success) {
    markLanded(s.journal, p.intent_id);
    return { status: "paid" as const, tx: signed.tx, response, settlement };
  }
  return { status: "refused" as const, tx: signed.tx, response, reason: settlement?.errorReason ?? decodeRequiredError(response) };
}

function decodeRequiredError(r: Response) {
  const h = r.headers.get("PAYMENT-REQUIRED");
  return h ? decodeHeader<PaymentRequired>(h).error : `HTTP ${r.status}`;
}
