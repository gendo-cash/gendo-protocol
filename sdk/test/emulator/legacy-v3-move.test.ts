// Moving a version-3 vault (holds, before the shared contract) into a current one.
import { beforeAll, describe, expect, it } from "vitest";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { toPlutusAddress } from "../../src/core/address.js";
import { readConfig } from "../../src/core/chain.js";
import { heldToData } from "../../src/core/data.js";
import { explainTx } from "../../src/core/explain.js";
import { makeVaultV3, vaultVersionOf } from "../../src/core/legacy.js";
import * as owner from "../../src/core/owner.js";
import { makeVault, type Vault } from "../../src/core/vault.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";
import { createV3Vault, grantV3 } from "../v3-world.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let old: Vault;
let fresh: Vault;
let unit: string;

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  old = await createV3Vault(lucid, emulator, w.a, [w.a.pkh, w.b.pkh], 2n, 30n * ADA);
  unit = await grantV3(lucid, emulator, old, w.a, [w.a, w.b], w.agent.pkh, w.payee.address, 20n * ADA);
  // Shaped like a held payment: anyone can send one, and the old vault's owners can sweep it.
  const held = heldToData({ payee: toPlutusAddress(w.payee.address), releaseAfter: 0n, agent: w.agent.pkh, allowance: unit.slice(56), intentHash: "1e".repeat(32), releaseFee: 450_000n });
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToContract(old.address, { kind: "inline", value: held }, { lovelace: 3n * ADA }).complete(), [w.a]);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh], threshold: 2n, paused: false, maxTxValidityMs: 3_600_000n, apps: [], holdMs: 120_000n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  fresh = created.vault;
});

const sum = async (address: string) => (await lucid.utxosAt(address)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);

describe("moving a v3 vault to the shared contract (emulator)", () => {
  it("knows each vault's version from its id, and the two codes give different addresses", () => {
    expect(vaultVersionOf({ network: "Custom", seed: old.seed }, old.hash)?.version).toBe(3);
    expect(vaultVersionOf({ network: "Custom", seed: fresh.seed }, fresh.hash)?.version).toBe(4);
    expect(makeVaultV3("Custom", old.seed).hash).not.toBe(makeVault("Custom", old.seed).hash);
  });

  it("legacy_v3_move: the treasury, the agent's budget and a held-shaped UTxO land in the current vault; only the config stays", async () => {
    const before = await sum(fresh.address);
    const moving = (await lucid.utxosAt(old.address)).filter((u) => !(u.assets[old.configUnit] ?? 0n)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);
    expect(moving).toBe(53n * ADA);
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const tx = await owner.moveToCurrentVault(lucid, old, fresh, (await readConfig(lucid, fresh)).config, [w.a.pkh, w.b.pkh]);
    expect(tx.toTransaction().body().withdrawals()).toBeUndefined(); // the old code runs alone
    const inputs = await lucid.utxosAt(old.address);
    expect(explainTx(tx.toCBOR(), old, inputs, { version: 3 }).warnings.join()).not.toMatch(/runs scripts other/);
    await signAndSubmit(lucid, emulator, tx, [w.a, w.b]);
    expect((await sum(fresh.address)) - before).toBe(moving);
    const left = await lucid.utxosAt(old.address);
    expect(left).toHaveLength(1);
    expect(left[0]!.assets[old.configUnit]).toBe(1n);
  });
});
