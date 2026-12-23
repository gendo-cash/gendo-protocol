import { beforeAll, describe, expect, it } from "vitest";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import { heldOutputs } from "../../src/core/hold.js";
import * as owner from "../../src/core/owner.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, collateralOf, emulatorWorld, party, signAndSubmit } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
const agent = party(0n);
const home = party(0n);
const at = async (address: string) => (await lucid.utxosAt(address)).reduce((n, u) => n + u.assets.lovelace!, 0n);

async function wallet(fund: bigint) {
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const made = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund, now: w.emulator.now() });
  await signAndSubmit(lucid, w.emulator, made.tx, [w.a]);
  return made;
}
const save = async (vault: Vault, lovelace: bigint) => {
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  await signAndSubmit(lucid, w.emulator, await owner.fundTreasury(lucid, vault, { lovelace }), [w.a]);
};

beforeAll(async () => {
  w = await emulatorWorld();
  lucid = w.lucid;
});

describe("taking money out (emulator)", () => {
  it("one signature sends budget, waiting payment and savings to the owner; only the config stays", async () => {
    const { vault, allowanceUnit } = await wallet(25n * ADA);
    w.emulator.awaitBlock(3);
    const collateral = await collateralOf(lucid, agent);
    lucid.selectWallet.fromAddress(agent.address, [collateral]);
    const pay = await buildAgentSpend({
      lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, allowanceUnit), now: w.emulator.now(),
      payments: [{ to: w.stranger.address, assets: { lovelace: 3n * ADA } }], intentId: crypto.randomUUID(), purpose: "waiting",
    });
    await signAndSubmit(lucid, w.emulator, pay.tx, [agent]);
    await save(vault, 7n * ADA);
    expect(heldOutputs(await lucid.utxosAt(vault.address), vault)).toHaveLength(1);

    const config = await readConfig(lucid, vault);
    const inside = (await at(vault.address)) - config.utxo.assets.lovelace!;
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    await signAndSubmit(lucid, w.emulator, await owner.takeAllOut(lucid, vault, config, home.address, [w.a.pkh]), [w.a]);
    expect(await at(home.address)).toBe(inside);
    expect((await lucid.utxosAt(vault.address)).map((u) => Object.keys(u.assets).includes(vault.configUnit))).toEqual([true]);
  });

  it("the most it takes at once still fits, and a second turn takes the rest", async () => {
    const { vault } = await wallet(25n * ADA);
    for (let i = 0; i < owner.MAX_TAKEN_OUT + 1; i++) await save(vault, 3n * ADA);
    for (let left = 2; left > 0; left--) {
      lucid.selectWallet.fromPrivateKey(w.a.privateKey);
      await signAndSubmit(lucid, w.emulator, await owner.takeAllOut(lucid, vault, await readConfig(lucid, vault), home.address, [w.a.pkh]), [w.a]);
    }
    expect(await lucid.utxosAt(vault.address)).toHaveLength(1);
  }, 60_000);

  it("part of the savings, or all of them; never a sliver left behind", async () => {
    const { vault, allowanceUnit } = await wallet(25n * ADA);
    await save(vault, 10n * ADA);
    const take = async (x: bigint | "all") => {
      lucid.selectWallet.fromPrivateKey(w.a.privateKey);
      return owner.withdrawSavings(lucid, vault, await readConfig(lucid, vault), home.address, x, [w.a.pkh]);
    };
    const before = await at(home.address);
    await signAndSubmit(lucid, w.emulator, await take(4n * ADA), [w.a]);
    expect(await at(home.address)).toBe(before + 4n * ADA);
    await expect(take(5n * ADA)).rejects.toThrow(/leave at least 2 ADA/);
    await signAndSubmit(lucid, w.emulator, await take("all"), [w.a]);
    expect(await at(home.address)).toBe(before + 10n * ADA);
    expect(await treasuryUtxos(lucid, vault)).toEqual([]);
    expect((await readAllowance(lucid, vault, allowanceUnit)).datum.agent).toBe(agent.pkh);
    await expect(take("all")).rejects.toThrow(/empty/);
  });

  it("nobody but the owners can", async () => {
    const { vault } = await wallet(25n * ADA);
    lucid.selectWallet.fromPrivateKey(w.b.privateKey);
    await expect(owner.takeAllOut(lucid, vault, await readConfig(lucid, vault), w.b.address, [w.b.pkh])).rejects.toThrow();
  });
});
