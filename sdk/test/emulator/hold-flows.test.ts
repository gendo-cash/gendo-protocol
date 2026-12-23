// Trusted payees are paid directly; anyone else through a held output at the vault that the owners can cancel for `hold_ms`.
import { beforeAll, describe, expect, it } from "vitest";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { buildAgentSpend } from "../../src/core/agent.js";
import { toPlutusAddress } from "../../src/core/address.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { credentialToAddress } from "@lucid-evolution/lucid";
import { buildCancel, buildRelease, heldOutputs, HoldError } from "../../src/core/hold.js";
import { RELEASE_FEE_INLINE, heldFromData, heldToData } from "../../src/core/data.js";
import { intentHash } from "../../src/core/intent.js";
import { LimitError } from "../../src/core/limits.js";
import * as owner from "../../src/core/owner.js";
import { evaluate, type SignerPolicy } from "../../src/node/signer/policy.js";
import { emptyState } from "../../src/node/signer/state.js";
import { policyFromAllowance } from "../../src/node/signer/core.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let unit: string;
const HOUR = 3_600_000n;
const HOLD = 120_000n;
const CAP = 50n * ADA;

async function agentCtx() {
  const collateral = await collateralOf(lucid, w.agent);
  lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
  return { lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit), now: emulator.now() };
}

const heldAt = async (txHash: string) =>
  (await lucid.utxosAt(vault.address)).filter((u) => u.txHash === txHash && !(u.assets[unit] ?? 0n));

beforeAll(async () => {
  w = await emulatorWorld({ logicRef: false }); // no copy of the logic: every tx carries it, and holds carry the inline release fee
  ({ lucid, emulator } = w);
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: HOLD });
  vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await signAndSubmit(lucid, emulator, await owner.fundTreasury(lucid, vault, { lovelace: 200n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  const granted = await owner.grantAllowance(
    lucid,
    vault,
    await readConfig(lucid, vault),
    {
      agent: w.agent.pkh,
      destinations: [w.payee.address],
      caps: [{ policy: "", name: "", windowCap: CAP, txCap: CAP }],
      periodMs: 24n * HOUR,
      windowStart: now - 120_000n,
      expiresAt: now + 30n * 24n * HOUR,
      maxFee: 2n * ADA,
      fund: { lovelace: 100n * ADA },
    },
    [w.a.pkh],
    { fromTreasury: await treasuryUtxos(lucid, vault) },
  );
  unit = granted.unit;
  await signAndSubmit(lucid, emulator, granted.tx, [w.a]);
}, 120_000);

describe("agent payments through a hold (emulator)", () => {
  it("held_output_carries_release_fee: a stranger's payment waits at the vault with its HeldDatum and its own release fee", async () => {
    const ctx = await agentCtx();
    const built = await buildAgentSpend({ ...ctx, payments: [{ to: w.stranger.address, assets: { lovelace: 3n * ADA } }], intentId: crypto.randomUUID(), purpose: "untrusted" });
    const releaseAfter = built.validity.upper + HOLD;
    // No reference script here: the release fee for an inline-script release.
    expect(built.held).toEqual([{ payee: w.stranger.address, releaseAfter, outputIndex: 0, releaseFee: RELEASE_FEE_INLINE }]);
    expect(built.next.spent[0]).toBe(3n * ADA + RELEASE_FEE_INLINE + built.fee); // the release fee is charged to the caps too
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    const held = await heldAt(built.tx.toHash());
    expect(held).toHaveLength(1);
    expect(held[0]!.assets).toEqual({ lovelace: 3n * ADA + RELEASE_FEE_INLINE });
    expect(heldFromData(held[0]!.datum!)).toEqual({
      payee: toPlutusAddress(w.stranger.address),
      releaseAfter,
      agent: w.agent.pkh,
      allowance: unit.slice(56),
      intentHash: intentHash(built.intent),
      releaseFee: RELEASE_FEE_INLINE,
    });
    // The intent records what the payee gets, not the fee the hold carries.
    expect(built.intent.payments).toEqual([{ to: w.stranger.address, assets: { lovelace: String(3n * ADA) } }]);
    expect(await lucid.utxosAt(w.stranger.address)).toHaveLength(1); // only its starting funds
  });

  it("trusted_payee_paid_directly: a payee on the list gets no hold", async () => {
    const ctx = await agentCtx();
    const before = (await lucid.utxosAt(w.payee.address)).length;
    const built = await buildAgentSpend({ ...ctx, payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }], intentId: crypto.randomUUID(), purpose: "trusted" });
    expect(built.held).toEqual([]);
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    expect(await heldAt(built.tx.toHash())).toEqual([]);
    expect(await lucid.utxosAt(w.payee.address)).toHaveLength(before + 1);
  });

  it("mixed_trusted_and_held: one tx pays the payee directly and holds the stranger's; both count", async () => {
    const ctx = await agentCtx();
    const spentBefore = ctx.allowance.datum.spent[0]!;
    const built = await buildAgentSpend({
      ...ctx,
      payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }, { to: w.stranger.address, assets: { lovelace: 4n * ADA } }],
      intentId: crypto.randomUUID(), purpose: "mixed",
    });
    expect(built.held).toEqual([{ payee: w.stranger.address, releaseAfter: built.validity.upper + HOLD, outputIndex: 1, releaseFee: RELEASE_FEE_INLINE }]);
    expect(built.next.spent[0]).toBe(spentBefore + 6n * ADA + RELEASE_FEE_INLINE + built.fee);
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    const held = await heldAt(built.tx.toHash());
    expect(held.map((u) => [u.outputIndex, u.assets.lovelace])).toEqual([[1, 4n * ADA + RELEASE_FEE_INLINE]]);
    expect((await readAllowance(lucid, vault, unit)).datum.spent[0]).toBe(built.next.spent[0]);
  });

  it("signer_counts_held_payments: the daemon signs a held payment to anyone and charges it to its budget", async () => {
    const ctx = await agentCtx();
    const built = await buildAgentSpend({ ...ctx, payments: [{ to: w.stranger.address, assets: { lovelace: 1n * ADA } }], intentId: crypto.randomUUID(), purpose: "signer" });
    const policy: SignerPolicy = {
      agentKeyHash: w.agent.pkh, vaultAddress: vault.address, allowanceUnit: unit, destinations: [w.payee.address],
      maxTxPerHour: 10, maxPerDay: { lovelace: 100n * ADA }, maxTtlMs: 15 * 60_000, allowCoSigned: false, allowHeld: true,
      slot: { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: lucid.slotToUnixTime(1) - lucid.slotToUnixTime(0) },
    };
    // 1 ADA is under the minimum for an output at the vault with a datum, so the held value is topped up.
    const heldLovelace = built.tx.toTransaction().body().outputs().get(0).amount().coin();
    expect(heldLovelace).toBeGreaterThan(1n * ADA);
    expect(evaluate(policy, emptyState(), built.tx.toCBOR(), emulator.now())).toMatchObject({ ok: true, out: { lovelace: heldLovelace + built.fee } });
    // A signer configured as a strict allowlist (no allowHeld) refuses held payments to strangers.
    expect(evaluate({ ...policy, allowHeld: undefined }, emptyState(), built.tx.toCBOR(), emulator.now())).toMatchObject({ ok: false, reason: expect.stringMatching(/held/) });
    // A budget too small for the held amount refuses it: a hold is not free money.
    expect(evaluate({ ...policy, maxPerDay: { lovelace: 1n * ADA } }, emptyState(), built.tx.toCBOR(), emulator.now())).toMatchObject({ ok: false });
  });

  it("the in-process signer, read off the allowance, allows held payments (the allowance's list is only who skips the hold)", async () => {
    const al = await readAllowance(lucid, vault, unit);
    const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: 1000 };
    expect(policyFromAllowance({ datum: al.datum, unit, vault, network: "Custom", slot }).allowHeld).toBe(true);
  });

  it("hold_counts_against_cap: a held payment over the window cap is refused before building", async () => {
    const ctx = await agentCtx();
    const left = CAP - ctx.allowance.datum.spent[0]!;
    const err = await buildAgentSpend({ ...ctx, payments: [{ to: w.stranger.address, assets: { lovelace: left + 1n } }], intentId: crypto.randomUUID(), purpose: "too much" }).catch((e) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect((err as LimitError).code).toBe("WINDOW_CAP");
  });
});

describe("releasing and cancelling held payments (emulator)", () => {
  /** An agent payment to `to` that lands held; a short validity keeps the hold close. */
  async function holdFor(to: string, lovelace: bigint) {
    const ctx = await agentCtx();
    const built = await buildAgentSpend({ ...ctx, payments: [{ to, assets: { lovelace } }], intentId: crypto.randomUUID(), purpose: "held", validityMs: 120_000 });
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
    return heldOutputs(await lucid.utxosAt(vault.address), vault).find((h) => h.utxo.txHash === built.tx.toHash())!;
  }
  const passHold = (releaseAfter: bigint) => {
    while (BigInt(emulator.now()) < releaseAfter) emulator.awaitBlock(1);
  };
  // Only bigints become strings: a replacer that stringifies everything turns the whole object into "[object Object]".
  const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
  const exactly = async (address: string, assets: Record<string, bigint>) =>
    (await lucid.utxosAt(address)).filter((u) => JSON.stringify(u.assets, big) === JSON.stringify(assets, big));

  it("release_waits_for_tip: refused with NOT_YET while the chain tip is before releaseAfter", async () => {
    const held = await holdFor(w.stranger.address, 2n * ADA);
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    const err = await buildRelease(lucid, vault, await readConfig(lucid, vault), held, { tipMs: Number(held.datum.releaseAfter) - 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(HoldError);
    expect((err as HoldError).code).toBe("NOT_YET");
  });

  it("releases_after_hold: anyone releases it after the hold; the payee gets the exact value", async () => {
    const held = await holdFor(w.stranger.address, 2n * ADA);
    passHold(held.datum.releaseAfter);
    lucid.selectWallet.fromPrivateKey(w.c.privateKey); // anyone pays the fee
    const owed = { lovelace: held.utxo.assets.lovelace! - held.datum.releaseFee }; // the hold pays its own release
    const before = (await exactly(w.stranger.address, owed)).length;
    const tx = await buildRelease(lucid, vault, await readConfig(lucid, vault), held, { tipMs: emulator.now() });
    await signAndSubmit(lucid, emulator, tx, [w.c]);
    expect(await exactly(w.stranger.address, owed)).toHaveLength(before + 1);
    expect(heldOutputs(await lucid.utxosAt(vault.address), vault).some((h) => h.utxo.txHash === held.utxo.txHash)).toBe(false);
  });

  it("releases_to_staked_address: a payee with a stake part still gets the whole held value", async () => {
    const staked = credentialToAddress("Custom", { type: "Key", hash: w.stranger.pkh }, { type: "Key", hash: w.payee.pkh });
    const held = await holdFor(staked, 2n * ADA);
    passHold(held.datum.releaseAfter);
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    await signAndSubmit(lucid, emulator, await buildRelease(lucid, vault, await readConfig(lucid, vault), held, { tipMs: emulator.now() }), [w.c]);
    expect(await exactly(staked, { lovelace: held.utxo.assets.lovelace! - held.datum.releaseFee })).toHaveLength(1);
  });

  it("release_collateral_covers_the_fee: a hold made without the reference script posts 150% of its 0.75 ADA fee", async () => {
    // The emulator doesn't check collateral; the ledger does (collateralPercentage 150).
    const held = await holdFor(w.stranger.address, 2n * ADA);
    passHold(held.datum.releaseAfter);
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    const body = (await buildRelease(lucid, vault, await readConfig(lucid, vault), held, { tipMs: emulator.now(), now: emulator.now() })).toTransaction().body();
    expect(body.fee()).toBe(held.datum.releaseFee);
    expect(body.total_collateral()! * 100n).toBeGreaterThanOrEqual(body.fee() * 150n);
  });

  it("underfunded_hold_is_topped_up: a release fee below the release's cost is made up by whoever releases it", async () => {
    // A hold carrying 0.45 ADA (sized for a release that references the script), released without it (~0.6 ADA).
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const datum = heldToData({ payee: toPlutusAddress(w.stranger.address), releaseAfter: 0n, agent: w.agent.pkh, allowance: unit.slice(56), intentHash: "1e".repeat(32), releaseFee: 450_000n });
    const tx = await lucid.newTx().pay.ToContract(vault.address, { kind: "inline", value: datum }, { lovelace: 3n * ADA }).complete();
    await signAndSubmit(lucid, emulator, tx, [w.d]);
    const held = heldOutputs(await lucid.utxosAt(vault.address), vault).find((h) => h.utxo.txHash === tx.toHash())!;
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    const release = await buildRelease(lucid, vault, await readConfig(lucid, vault), held, { tipMs: emulator.now(), now: emulator.now() });
    expect(release.toTransaction().body().fee()).toBeGreaterThan(450_000n);
    await signAndSubmit(lucid, emulator, release, [w.c]);
    expect(await exactly(w.stranger.address, { lovelace: 3n * ADA - 450_000n })).toHaveLength(1);
  });

  it("treasury_excludes_held: a waiting payment is not treasury", async () => {
    const held = await holdFor(w.stranger.address, 2n * ADA);
    expect((await treasuryUtxos(lucid, vault)).some((u) => u.txHash === held.utxo.txHash && u.outputIndex === held.utxo.outputIndex)).toBe(false);
  });

  it("owner_cancels_back_to_treasury: one owner's tap returns the exact value to the vault, as treasury", async () => {
    const held = await holdFor(w.stranger.address, 2n * ADA);
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const tx = await buildCancel(lucid, vault, await readConfig(lucid, vault), held, w.a.pkh, { now: emulator.now() });
    // A TTL, so its fate is decidable (the submitter refuses to track a tx without one).
    expect(tx.toTransaction().body().ttl()).toBeDefined();
    await signAndSubmit(lucid, emulator, tx, [w.a]);
    const back = (await treasuryUtxos(lucid, vault)).filter((u) => u.txHash === tx.toHash());
    expect(back.map((u) => [u.assets, u.datum ?? null])).toEqual([[held.utxo.assets, null]]);
    expect(heldOutputs(await lucid.utxosAt(vault.address), vault).some((h) => h.utxo.txHash === held.utxo.txHash)).toBe(false);
  });
});
