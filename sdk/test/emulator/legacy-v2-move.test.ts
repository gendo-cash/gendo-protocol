// Moving a version-2 vault (apps, before holds) into a v3 vault, through the v2 validator.
import { beforeAll, describe, expect, it } from "vitest";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { configFromDataV2, makeVaultV2, vaultVersionOf } from "../../src/core/legacy.js";
import { mintRedeemer } from "../../src/core/data.js";
import { readConfig } from "../../src/core/chain.js";
import * as owner from "../../src/core/owner.js";
import { explainTx } from "../../src/core/explain.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";
import { createV2Vault, grantV2, v2ConfigData } from "../v2-world.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let old: Vault;
let fresh: Vault;
let unit: string;

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  old = await createV2Vault(lucid, emulator, w.a, [w.a.pkh, w.b.pkh], 2n);
  unit = await grantV2(lucid, emulator, old, w.a, [w.a, w.b], w.agent.pkh, w.payee.address, 20n * ADA);
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh], threshold: 2n, paused: false, maxTxValidityMs: 3_600_000n, apps: [], holdMs: 120_000n });
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  fresh = created.vault;
});

const sum = async (address: string) => (await lucid.utxosAt(address)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);

describe("moving a v2 vault to v3 (emulator)", () => {
  it("knows each vault's version from its id", () => {
    expect(vaultVersionOf({ network: "Custom", seed: old.seed }, old.hash)?.version).toBe(2);
    expect(vaultVersionOf({ network: "Custom", seed: fresh.seed }, fresh.hash)?.version).toBe(4);
  });

  it("reads a v2 config as v3 with no hold", () => {
    expect(configFromDataV2(v2ConfigData([w.a.pkh], 1n))).toMatchObject({ owners: [w.a.pkh], threshold: 1n, apps: [], holdMs: 0n });
  });

  it("explains a v2 config in v2's shape (five fields, no hold)", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const seed = (await lucid.wallet().getUtxos()).find((u) => Object.keys(u.assets).length === 1)!;
    const v = makeVaultV2("Custom", { txHash: seed.txHash, outputIndex: seed.outputIndex });
    const tx = await lucid.newTx().collectFrom([seed])
      .mintAssets({ [v.configUnit]: 1n }, mintRedeemer("InitConfig")).attach.MintingPolicy(v.script)
      .pay.ToContract(v.address, { kind: "inline", value: v2ConfigData([w.a.pkh], 1n) }, { lovelace: 2n * ADA, [v.configUnit]: 1n })
      .complete();
    const config = (version?: 2) => explainTx(tx.toCBOR(), v, [seed], { version }).changes.find((c) => c.kind === "config");
    expect(config(2)).toMatchObject({ after: { owners: [w.a.pkh], threshold: 1n, holdMs: 0n } });
    expect(config()).toMatchObject({ after: null });
  });

  it("legacy_v2_move: everything but the old config lands in the v3 vault", async () => {
    const before = await sum(fresh.address);
    const moving = (await lucid.utxosAt(old.address)).filter((u) => !(u.assets[old.configUnit] ?? 0n)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const cfg = (await readConfig(lucid, fresh)).config;
    const tx = await owner.moveToCurrentVault(lucid, old, fresh, cfg, [w.a.pkh, w.b.pkh]);
    await signAndSubmit(lucid, emulator, tx, [w.a, w.b]);
    expect((await sum(fresh.address)) - before).toBe(moving);
    expect((await lucid.utxosAt(old.address)).some((u) => (u.assets[unit] ?? 0n) > 0n)).toBe(false);
  });
});
