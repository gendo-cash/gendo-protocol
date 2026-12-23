// A donation to the shared logic's reward account freezes every vault: a withdrawal must take the
// whole balance, and every vault tx withdraws zero. Anyone can sweep it out first.
import { describe, expect, it } from "vitest";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import { buildLogicSweep, judgeHash, logicRedeemer, logicRewardAddress, logicRewardBalance, type Judge } from "../../src/core/logic.js";
import { withdrawalRedeemer } from "../../src/core/guards.js";
import * as owner from "../../src/core/owner.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";

const HOUR = 3_600_000n;

async function world() {
  const w = await emulatorWorld();
  const { lucid, emulator } = w;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, created.vault, await readConfig(lucid, created.vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 10n * ADA }],
    periodMs: 24n * HOUR, windowStart: now - 120_000n, expiresAt: now + 30n * 24n * HOUR, maxFee: 2n * ADA, fund: { lovelace: 40n * ADA },
  }, [w.a.pkh]);
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
  const pay = async (id: string) => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    return buildAgentSpend({ lucid, vault: created.vault, collateral, config: await readConfig(lucid, created.vault), allowance: await readAllowance(lucid, created.vault, g.unit), now: emulator.now(), intentId: id, purpose: "p", payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }] });
  };
  return { ...w, pay, vault: created.vault };
}

// Rewards reach a script's account only through the ledger (a retired pool's deposit, a proposal's refund); the emulator can only be told.
const donate = (emulator: { chain: Record<string, { delegation: { rewards: bigint } }> }, n: bigint, j: Judge = "pay") => {
  emulator.chain[logicRewardAddress("Custom", j)]!.delegation.rewards = n;
};

describe("sweeping the shared logic's reward account", () => {
  it("nothing to sweep: no tx", async () => {
    const w = await world();
    w.lucid.selectWallet.fromPrivateKey(w.stranger.privateKey);
    for (const j of ["pay", "trade", "owner", "guard"] as const) {
      expect(await logicRewardBalance(w.lucid, j)).toBe(0n);
      expect(await buildLogicSweep(w.lucid, j)).toBeUndefined();
    }
  });

  it("a donation blocks the next vault tx; anyone's sweep unblocks it and keeps the donation", async () => {
    const w = await world();
    donate(w.emulator as never, 7n * ADA);
    expect(await logicRewardBalance(w.lucid, "pay")).toBe(7n * ADA);
    const blocked = await w.pay("blocked");
    await expect(signAndSubmit(w.lucid, w.emulator, blocked.tx, [w.agent])).rejects.toThrow(/reward balance/);

    w.lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const before = (await w.lucid.utxosAt(w.d.address)).reduce((n, u) => n + u.assets.lovelace!, 0n);
    const sweep = (await buildLogicSweep(w.lucid, "pay"))!;
    const t = sweep.toTransaction();
    expect(t.body().withdrawals()!.keys().get(0).to_address().to_bech32()).toBe(logicRewardAddress("Custom", "pay"));
    expect(withdrawalRedeemer(t, logicRewardAddress("Custom", "pay"))).toBe(logicRedeemer(judgeHash("Custom", "pay")));
    const vaultAddr = w.vault.address;
    expect((await w.lucid.utxosAt(vaultAddr)).length).toBeGreaterThan(0);
    await signAndSubmit(w.lucid, w.emulator, sweep, [w.d]);
    expect(await logicRewardBalance(w.lucid, "pay")).toBe(0n);
    const after = (await w.lucid.utxosAt(w.d.address)).reduce((n, u) => n + u.assets.lovelace!, 0n);
    expect(after).toBeGreaterThan(before + 6n * ADA); // the donation, less the fee

    await signAndSubmit(w.lucid, w.emulator, (await w.pay("after")).tx, [w.agent]);
  });

  it("each shared script's account can be swept, the guard's too", async () => {
    const w = await world();
    w.lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    for (const j of ["trade", "owner", "guard"] as const) {
      donate(w.emulator as never, 3n * ADA, j);
      await signAndSubmit(w.lucid, w.emulator, (await buildLogicSweep(w.lucid, j))!, [w.d]);
      expect(await logicRewardBalance(w.lucid, j)).toBe(0n);
    }
  });
});
