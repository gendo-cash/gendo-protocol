import { CML, type LucidEvolution, type Network } from "@lucid-evolution/lucid";
import { base64, hex } from "@scure/base";
import { awaitSettled } from "./chain.js";

export const X402_VERSION = 2;

export type Requirement = {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
};
export type Resource = { url: string; description?: string; mimeType?: string };
export type PaymentRequired = { x402Version: number; error?: string; resource: Resource; accepts: Requirement[] };
export type PaymentPayload = { x402Version: number; resource: Resource; accepted: Requirement; payload: { transaction: string; nonce: string } };
export type Settlement = { success: boolean; network: string; transaction: string; extra?: { status: string; confirmations: number }; errorReason?: string };

const NETWORK_IDS: Record<Network, string> = { Mainnet: "cardano:mainnet", Preprod: "cardano:preprod", Preview: "cardano:preview", Custom: "cardano:devnet" };
export const networkId = (n: Network) => NETWORK_IDS[n];

export const encodeHeader = (o: unknown) => base64.encode(new TextEncoder().encode(JSON.stringify(o)));
export const decodeHeader = <T>(h: string): T => JSON.parse(new TextDecoder().decode(base64.decode(h))) as T;
export const txToBase64 = (cborHex: string) => base64.encode(hex.decode(cborHex));
export const txFromBase64 = (b64: string) => hex.encode(base64.decode(b64));

export const unitOfAsset = (asset: string) => (asset === "lovelace" ? "lovelace" : asset.replace(".", ""));

const sameTerms = (a: Requirement, b: Requirement) =>
  a.scheme === b.scheme && a.network === b.network && a.amount === b.amount && a.asset === b.asset && a.payTo === b.payTo;

export type TxCheck = { hash: string; problem?: string };

export function checkPaymentTx(lucid: LucidEvolution, cborHex: string, nonce: string, want: Requirement, nowMs: number): TxCheck {
  const body = CML.Transaction.from_cbor_hex(cborHex).body();
  const hash = CML.hash_transaction(body).to_hex();
  const inputs = Array.from({ length: body.inputs().len() }, (_, i) => body.inputs().get(i)).map((x) => `${x.transaction_id().to_hex()}#${x.index()}`);
  if (!inputs.includes(nonce)) return { hash, problem: "invalid_nonce" };
  const unit = unitOfAsset(want.asset);
  let paid = 0n;
  for (let i = 0; i < body.outputs().len(); i++) {
    const out = body.outputs().get(i);
    if (out.address().to_bech32() !== want.payTo) continue;
    const value = out.amount();
    paid += unit === "lovelace" ? value.coin() : (value.multi_asset().get(CML.ScriptHash.from_hex(unit.slice(0, 56)), CML.AssetName.from_raw_bytes(hex.decode(unit.slice(56)))) ?? 0n);
  }
  if (paid < BigInt(want.amount)) return { hash, problem: "insufficient_amount" };
  const ttl = body.ttl();
  if (ttl === undefined) return { hash, problem: "missing_ttl" };
  const ttlMs = lucid.slotToUnixTime(Number(ttl));
  if (ttlMs <= nowMs || ttlMs > nowMs + want.maxTimeoutSeconds * 1000) return { hash, problem: "invalid_ttl" };
  return { hash };
}

export type PaywallOptions = { lucid: LucidEvolution; payTo: string; amount: bigint; asset?: string; description?: string; maxTimeoutSeconds?: number };

export function paywall(o: PaywallOptions) {
  const network = networkId(o.lucid.config().network!);
  const requirement: Requirement = {
    scheme: "exact",
    network,
    amount: String(o.amount),
    asset: o.asset ?? "lovelace",
    payTo: o.payTo,
    maxTimeoutSeconds: o.maxTimeoutSeconds ?? 600,
    extra: { confirmationPolicy: { l1Confirmations: 0 }, areFeesSponsored: false },
  };
  const claims = new Map<string, Promise<Settlement>>();
  const failed = (transaction: string, errorReason: string): Settlement => ({ success: false, network, transaction, errorReason });

  async function submitAndWait(cborHex: string, hash: string): Promise<Settlement> {
    try {
      await o.lucid.config().provider!.submitTx(cborHex);
    } catch (e) {
      claims.delete(hash);
      return failed(hash, String((e as Error)?.message ?? e).slice(0, 300));
    }
    await awaitSettled(o.lucid, cborHex, requirement.maxTimeoutSeconds * 1000);
    return { success: true, network, transaction: hash, extra: { status: "confirmed", confirmations: 0 } };
  }

  async function settle(header: string): Promise<Settlement> {
    let p: PaymentPayload;
    try {
      p = decodeHeader<PaymentPayload>(header);
    } catch {
      return failed("", "invalid_payload");
    }
    if (!p.accepted || !sameTerms(p.accepted, requirement)) return failed("", "requirements_mismatch");
    const cborHex = txFromBase64(p.payload.transaction);
    const check = checkPaymentTx(o.lucid, cborHex, p.payload.nonce, requirement, Date.now());
    if (check.problem) return failed(check.hash, check.problem);
    const claimed = claims.get(check.hash);
    if (claimed) return claimed;
    const settling = submitAndWait(cborHex, check.hash);
    claims.set(check.hash, settling);
    return settling;
  }

  async function handle(req: Request, serve: (req: Request) => Promise<Response> | Response): Promise<Response> {
    const required: PaymentRequired = { x402Version: X402_VERSION, resource: { url: req.url, description: o.description }, accepts: [requirement] };
    const header = req.headers.get("PAYMENT-SIGNATURE");
    if (!header) return paymentRequired(required, "PAYMENT-SIGNATURE header is required");
    const s = await settle(header);
    if (!s.success) return paymentRequired(required, s.errorReason ?? "settlement_failed");
    const res = await serve(req);
    const headers = new Headers(res.headers);
    headers.set("PAYMENT-RESPONSE", encodeHeader(s));
    return new Response(res.body, { status: res.status, headers });
  }

  return { requirement, settle, handle };
}

function paymentRequired(required: PaymentRequired, error: string) {
  return new Response(JSON.stringify({ error }), {
    status: 402,
    headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodeHeader({ ...required, error }) },
  });
}
