// What the shared contract costs, measured against the real scripts. The figures print on each run.
import { describe, expect, it } from "vitest";
import { buildAgentSpend } from "../../src/core/agent.js";
import { buildAgentTrade } from "../../src/core/apps/minswap/trade.js";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import * as owner from "../../src/core/owner.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";
import { tradeWorld } from "../trade-world.js";

const POOL = "860aadb43b75501995d896a52ce915b99d11cdce436b51ec079697ddd3841c8f";
const ada = (n: bigint) => (Number(n) / 1e6).toFixed(3);
const HOUR = 3_600_000n;

describe("costs (emulator)", () => {
  it("creating a wallet locks well under 3 ADA of deposit", async () => {
    const w = await emulatorWorld();
    w.lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const made = await owner.createWallet(w.lucid, { owner: w.a.pkh, agent: w.agent.pkh, fund: 20n * ADA, now: w.emulator.now() });
    const inline = await owner.createWallet(w.lucid, { owner: w.a.pkh, agent: w.agent.pkh, fund: 20n * ADA, now: w.emulator.now(), logicRef: null });
    const body = made.tx.toTransaction().body();
    let configAda = 0n;
    for (let i = 0; i < body.outputs().len(); i++) {
      const o = body.outputs().get(i);
      if (o.address().to_bech32() === made.vault.address && o.amount().coin() < 20n * ADA) configAda = o.amount().coin();
    }
    const fee = body.fee();
    console.log(`COST createWallet: config deposit ${ada(configAda)} ADA, fee ${ada(fee)} (logic referenced) / ${ada(inline.tx.toTransaction().body().fee())} (inline); forwarder ${made.vault.script.script.length / 2} B`);
    expect(configAda).toBeLessThan(3n * ADA);
    expect(fee).toBeLessThan(inline.tx.toTransaction().body().fee());
    await signAndSubmit(w.lucid, w.emulator, made.tx, [w.a]);
  });

  it("an agent payment costs less with the logic referenced than inline", async () => {
    const w = await emulatorWorld();
    const { lucid, emulator } = w;
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const c = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
    await signAndSubmit(lucid, emulator, c.tx, [w.a]);
    const now = BigInt(emulator.now());
    const g = await owner.grantAllowance(lucid, c.vault, await readConfig(lucid, c.vault), { agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 10n * ADA }], periodMs: 24n * HOUR, windowStart: now - 120_000n, expiresAt: now + 30n * 24n * HOUR, maxFee: 2n * ADA, fund: { lovelace: 40n * ADA } }, [w.a.pkh]);
    await signAndSubmit(lucid, emulator, g.tx, [w.a]);
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    const req = { lucid, vault: c.vault, collateral, config: await readConfig(lucid, c.vault), allowance: await readAllowance(lucid, c.vault, g.unit), now: emulator.now(), intentId: "c", purpose: "c", payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }] };
    const referenced = await buildAgentSpend(req);
    const inline = await buildAgentSpend({ ...req, logicRef: null });
    console.log(`COST agent payment fee: ${ada(referenced.fee)} ADA referenced, ${ada(inline.fee)} ADA inline; tx ${referenced.tx.toCBOR().length / 2} B / ${inline.tx.toCBOR().length / 2} B`);
    expect(referenced.fee).toBeLessThan(inline.fee);
    expect(referenced.fee).toBeLessThan(1n * ADA);
  });

  it("a trade fits and its fee stays under the agent's 1.5 ADA max", async () => {
    const w = await tradeWorld({ pools: [POOL], maxSlippageBps: 300n, maxBatcherFee: 2_000_000n, maxOrderTtlMs: HOUR, maxCancelTip: 500_000n });
    const ctx = await w.agentCtx();
    const t = await buildAgentTrade({ ...ctx, pool: POOL, amountIn: 2n * ADA, aToB: true, intentId: "cost", purpose: "c" });
    console.log(`COST trade fee: ${ada(t.fee)} ADA (logic and adapter referenced); tx ${t.tx.toCBOR().length / 2} B`);
    expect(t.fee).toBeLessThan(1_500_000n);
    await signAndSubmit(w.lucid, w.emulator, t.tx, [w.agent]);
  });
});
