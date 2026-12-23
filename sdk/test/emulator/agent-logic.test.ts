// An agent payment runs the shared logic: exactly its zero withdrawal, the script by reference
// when the network has a copy (cheaper) or inline; the post-build guard refuses anything else.
import { beforeAll, describe, expect, it } from "vitest";
import { CML, type Emulator, type LucidEvolution } from "@lucid-evolution/lucid";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import { assertAgentShape, bodyOf } from "../../src/core/guards.js";
import { logicRewardAddress } from "../../src/core/logic.js";
import { minswapAdapter } from "../../src/core/apps/minswap/adapter.js";
import * as owner from "../../src/core/owner.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";

const HOUR = 3_600_000n;
let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let unit: string;

async function ctx() {
  const collateral = await collateralOf(lucid, w.agent);
  lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
  return { lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit), now: emulator.now(), intentId: `i-${Math.random()}`, purpose: "test" };
}

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
  vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 10n * ADA }],
    periodMs: 24n * HOUR, windowStart: now - 120_000n, expiresAt: now + 30n * 24n * HOUR, maxFee: 2n * ADA, fund: { lovelace: 40n * ADA },
  }, [w.a.pkh]);
  unit = g.unit;
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
}, 60_000);

describe("an agent payment runs the shared logic", () => {
  it("withdraws exactly zero from the logic; by reference it costs less than inline, and both land", async () => {
    const pay = [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }];
    const inline = await buildAgentSpend({ ...(await ctx()), payments: pay, logicRef: null });
    const referenced = await buildAgentSpend({ ...(await ctx()), payments: pay });
    for (const b of [inline, referenced]) {
      const wd = bodyOf(b.tx).withdrawals()!;
      expect(wd.len()).toBe(1);
      expect(wd.keys().get(0).to_address().to_bech32()).toBe(logicRewardAddress("Custom", "pay"));
    }
    expect(referenced.fee).toBeLessThan(inline.fee);
    await signAndSubmit(lucid, emulator, referenced.tx, [w.agent]);
    await signAndSubmit(lucid, emulator, (await buildAgentSpend({ ...(await ctx()), payments: pay, logicRef: null })).tx, [w.agent]);
  });

  it("the guard refuses an agent tx without the logic's withdrawal, or with another one beside it", async () => {
    const c = await ctx();
    const built = await buildAgentSpend({ ...c, payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }] });
    const shape = { outputs: 2, fee: built.fee, withdrawals: [logicRewardAddress("Custom", "pay")] };
    expect(() => assertAgentShape(built.tx.toCBOR(), c.allowance.utxo, c.collateral, shape)).not.toThrow();
    const withWithdrawals = (rewards: string[]) => {
      const t = CML.Transaction.from_cbor_hex(built.tx.toCBOR());
      const body = t.body();
      const map = CML.MapRewardAccountToCoin.new();
      for (const r of rewards) map.insert(CML.RewardAddress.from_address(CML.Address.from_bech32(r))!, 0n);
      body.set_withdrawals(map);
      return CML.Transaction.new(body, t.witness_set(), true, t.auxiliary_data()).to_cbor_hex();
    };
    expect(() => assertAgentShape(withWithdrawals([]), c.allowance.utxo, c.collateral, shape)).toThrow(/withdrawals/);
    expect(() => assertAgentShape(withWithdrawals([logicRewardAddress("Custom", "pay"), minswapAdapter("Custom").rewardAddress]), c.allowance.utxo, c.collateral, shape)).toThrow(/withdrawals/);
  });
});
