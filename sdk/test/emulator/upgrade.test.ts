// Switching a vault's logics through the guard: proposed by the owners, waiting out the delay (any one owner
// may cancel), then activated by anyone. The vault keeps its address and its agent keeps paying.
import { describe, expect, it } from "vitest";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import { currentLogics } from "../../src/core/logic.js";
import * as owner from "../../src/core/owner.js";
import { activateLogics, cancelLogics, proposeLogics } from "../../src/core/upgrade.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";

const HOUR = 3_600_000n;

async function world() {
  const w = await emulatorWorld();
  const { lucid, emulator } = w;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh], threshold: 2n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  const vault = created.vault;
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 10n * ADA }],
    periodMs: 24n * HOUR, windowStart: now - 120_000n, expiresAt: now + 30n * 24n * HOUR, maxFee: 2n * ADA, fund: { lovelace: 40n * ADA },
  }, [w.a.pkh, w.b.pkh]);
  await signAndSubmit(lucid, emulator, g.tx, [w.a, w.b]);
  const pays = async (id: string) => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    const built = await buildAgentSpend({ lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, g.unit), now: emulator.now(), intentId: id, purpose: "p", payments: [{ to: w.payee.address, assets: { lovelace: 2n * ADA } }] });
    await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
  };
  const as = (p: { privateKey: string }) => lucid.selectWallet.fromPrivateKey(p.privateKey);
  return { ...w, vault, pays, as };
}

describe("switching logics (emulator)", () => {
  it("proposed by the owners, cancelled by one of them, proposed again, activated by anyone once due", async () => {
    const w = await world();
    const { lucid, emulator, vault } = w;
    const next = [...currentLogics()].reverse();

    w.as(w.a);
    const first = await proposeLogics(lucid, vault, await readConfig(lucid, vault), next, [w.a.pkh, w.b.pkh]);
    await signAndSubmit(lucid, emulator, first.tx, [w.a, w.b]);
    expect((await readConfig(lucid, vault)).config.pending).toEqual({ logics: next, after: BigInt(first.after) });

    // Any one owner cancels before it's due.
    w.as(w.b);
    await signAndSubmit(lucid, emulator, await cancelLogics(lucid, vault, await readConfig(lucid, vault), w.b.pkh), [w.b]);
    expect((await readConfig(lucid, vault)).config.pending).toBeUndefined();

    w.as(w.a);
    const again = await proposeLogics(lucid, vault, await readConfig(lucid, vault), next, [w.a.pkh, w.b.pkh]);
    await signAndSubmit(lucid, emulator, again.tx, [w.a, w.b]);
    // Until activated the old logics judge, so the agent keeps paying.
    await w.pays("before");
    w.as(w.d);
    await expect(activateLogics(lucid, vault, await readConfig(lucid, vault))).rejects.toThrow(/isn't due/);

    emulator.awaitSlot(Math.ceil((again.after - emulator.now()) / 1000) + 5);
    w.as(w.d);
    const before = vault.address;
    await signAndSubmit(lucid, emulator, await activateLogics(lucid, vault, await readConfig(lucid, vault)), [w.d]);
    const after = (await readConfig(lucid, vault)).config;
    expect(after.logics).toEqual(next);
    expect(after.pending).toBeUndefined();
    expect(vault.address).toBe(before);
    await w.pays("after");
  });

  it("a switch can't be cancelled once due", async () => {
    const w = await world();
    const { lucid, emulator, vault } = w;
    w.as(w.a);
    const p = await proposeLogics(lucid, vault, await readConfig(lucid, vault), [...currentLogics()].reverse(), [w.a.pkh, w.b.pkh]);
    await signAndSubmit(lucid, emulator, p.tx, [w.a, w.b]);
    emulator.awaitSlot(Math.ceil((p.after - emulator.now()) / 1000) + 5);
    await expect(cancelLogics(lucid, vault, await readConfig(lucid, vault), w.a.pkh)).rejects.toThrow(/due/);
  });
});
