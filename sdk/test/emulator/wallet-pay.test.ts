// get_balance and the wallet pay: what an agent sees is a wallet. Sent now to a trusted payee, sent
// and settling after the hold to anyone else, or a plain sentence when it can't pay.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { heldOutputs } from "../../src/core/hold.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import type { Vault } from "../../src/core/vault.js";
import { balance, sessionFromParts, walletPay, type AgentSession } from "../../src/node/session.js";
import { witnessFor } from "../../src/node/signer/core.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let s: AgentSession;
const HOLD = 120_000n;

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 3_600_000n, apps: [], holdMs: HOLD });
  vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await signAndSubmit(lucid, emulator, await owner.fundTreasury(lucid, vault, { lovelace: 100n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  // 20 ADA per payment and per period: going over what is left reads as "not enough funds".
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 20n * ADA, txCap: 20n * ADA }],
    periodMs: 86_400_000n, windowStart: now - 3_600_000n, expiresAt: now + 30n * 86_400_000n, maxFee: 2n * ADA, fund: { lovelace: 60n * ADA },
  }, [w.a.pkh], { fromTreasury: await treasuryUtxos(lucid, vault) });
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
  const q: ChainQuery = { txExists: async () => false, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => emulator.now(), txMetadata: async () => undefined };
  s = sessionFromParts({ lucid, vault, unit: g.unit, home: mkdtempSync(join(tmpdir(), "gendo-wallet-")), q, sign: async (cbor) => witnessFor(cbor, w.agent.privateKey) });
}, 120_000);

describe("the agent's wallet", () => {
  it("pay_stranger_is_sent_and_settles_after_hold", async () => {
    const r = await walletPay(s, { to: w.stranger.address, amount_ada: 3, intent_id: "W-1", purpose: "stranger" });
    expect(r.status).toBe("sent");
    const sent = r as { tx: string; settles_at: string };
    const held = heldOutputs(await lucid.utxosAt(vault.address), vault).find((h) => h.utxo.txHash === sent.tx)!;
    expect(sent.settles_at).toBe(new Date(Number(held.datum.releaseAfter)).toISOString());
    expect(s.held.byIntent("W-1")).toMatchObject({ tx: sent.tx, outputIndex: held.utxo.outputIndex, payee: w.stranger.address, settlesAt: Number(held.datum.releaseAfter), state: "pending" });
    expect(JSON.stringify(r)).not.toMatch(/hold|TX_CAP|DESTINATION/);
  });

  it("pay_trusted_is_sent_now", async () => {
    const before = emulator.now();
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 2, intent_id: "W-2", purpose: "trusted" });
    expect(r.status).toBe("sent");
    expect(Date.parse((r as { settles_at: string }).settles_at)).toBeLessThanOrEqual(emulator.now());
    expect(Date.parse((r as { settles_at: string }).settles_at)).toBeGreaterThanOrEqual(before - 60_000);
    expect(s.held.byIntent("W-2")).toBeUndefined();
  });

  it("pay_over_balance_fails_plainly", async () => {
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 15, intent_id: "W-3", purpose: "too much" });
    expect(r).toMatchObject({ status: "failed" });
    expect((r as { error: string }).error).toMatch(/^more than this wallet can spend right now \(\d+(\.\d+)? ADA left/);
  });

  it("a refusal reaches the owners' report raw, while the agent sees a plain sentence", async () => {
    const raw: unknown[] = [];
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 15, intent_id: "W-3b", purpose: "too much" }, (b) => raw.push(b));
    expect(r).toMatchObject({ status: "failed" });
    expect(raw).toEqual([expect.objectContaining({ status: "blocked", code: expect.any(String) })]);
  });

  it("pay_twice_is_already_sent", async () => {
    const r = await walletPay(s, { to: w.stranger.address, amount_ada: 3, intent_id: "W-1", purpose: "stranger" });
    expect(r).toEqual({ status: "already_sent", tx: s.held.byIntent("W-1")!.tx });
    expect(s.held.all().filter((x) => x.intentId === "W-1")).toHaveLength(1);
  });

  it("balance_counts_pending_and_fee_funds", async () => {
    const b = await balance(s);
    expect(b).toMatchObject({ status: "on", pending: { count: 1, ada: 3 } });
    expect(b).not.toHaveProperty("fee_funds_ada"); // no second balance: a hold pays its own release
    // 20 ADA a period minus what the allowance has spent (payments plus their fees).
    expect(b.balance_ada).toBe(Number(20n * ADA - (await readAllowance(lucid, vault, s.unit)).datum.spent[0]!) / 1e6);
    expect(b.max_per_payment_ada).toBe(b.balance_ada);
    expect(b).not.toHaveProperty("warning");
    expect(JSON.stringify(b)).not.toMatch(/hold|payee|cap/i);
  });

  it("little_own_ada_no_warning: with under 3 ADA of its own (still enough collateral) the agent pays with nothing to warn about", async () => {
    lucid.selectWallet.fromPrivateKey(w.agent.privateKey);
    await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddress(w.stranger.address, { lovelace: 2_200_000n }).complete(), [w.agent]);
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 1, intent_id: "W-4", purpose: "low" });
    expect(r, JSON.stringify(r)).toEqual({ status: "sent", tx: (r as { tx: string }).tx, settles_at: (r as { settles_at: string }).settles_at });
    expect(await balance(s)).not.toHaveProperty("warning");
  });

  it("fee_funds_too_low_fails_plainly: under the collateral floor the payment fails, naming the address to top up", async () => {
    lucid.selectWallet.fromPrivateKey(w.agent.privateKey);
    await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddress(w.stranger.address, { lovelace: 1_000_000n }).complete(), [w.agent]);
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 1, intent_id: "W-5", purpose: "too low" });
    expect(r).toMatchObject({ status: "failed" });
    expect((r as { error: string }).error).toMatch(new RegExp(`^this wallet needs a few more ADA at its own address to pay \\(it has \\d+(\\.\\d+)? ADA\\); ask the owner to send some to ${w.agent.address}$`));
  });

  it("a_refusal_is_not_blamed_on_fee_funds: with fee funds low and the wallet off, it says the wallet is off", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await signAndSubmit(lucid, emulator, await owner.pause(lucid, vault, await readConfig(lucid, vault), [w.a.pkh]), [w.a]);
    const r = await walletPay(s, { to: w.payee.address, amount_ada: 1, intent_id: "W-6", purpose: "off" });
    expect(r).toMatchObject({ status: "failed", error: "this wallet has been turned off by its owner" });
  });
});
