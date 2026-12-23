// SundaeSwap in the catalogue, and the adapter script the SDK derives for each network.
import { applyDoubleCborEncoding, applyParamsToScript, getAddressDetails, mintingPolicyToId, scriptFromNative, validatorToScriptHash } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import blueprint from "../../../onchain/plutus.json" with { type: "json" };
import scripts from "../fixtures/sundae-v3-scripts.json" with { type: "json" };
import { appFor } from "../../src/core/apps/catalogue.js";
import { settingsFromData } from "../../src/core/apps/sundae/data.js";
import { sundaeAdapter, sundaeAppConfig, type SundaeDeployment } from "../../src/core/apps/sundae/adapter.js";
import { SUNDAE_ORDER_SCRIPT } from "../../src/core/apps/sundae/order-script.js";
import { refHolderAddress } from "../../src/core/vault.js";

const payHash = (a: string) => getAddressDetails(a).paymentCredential!.hash;

describe("SundaeSwap in the catalogue", () => {
  it("preprod names Sundae's own V3 deployment (the fixture's hashes)", () => {
    const n = appFor<SundaeDeployment>("sundae", "Preprod")!.network;
    expect(n.deployment).toEqual({ poolScript: scripts.preprod.poolSpend.hash, poolPolicy: scripts.preprod.poolMintPolicyId, orderScript: scripts.preprod.orderSpend.hash });
    expect(payHash(n.orderAddress)).toBe(scripts.preprod.orderSpend.hash);
    expect(getAddressDetails(n.orderAddress).stakeCredential).toBeUndefined();
    expect(payHash(n.poolAddress)).toBe(scripts.preprod.poolSpend.hash);
  });
  it("preprod's adapter is pinned to its published reference", () => {
    expect(appFor("sundae", "Preprod")!.network.adapterRef).toEqual({ txHash: "ed729c7457951cd03c9ccec38c772aa96e13b188091111e0b120d0c653cd2df8", outputIndex: 0 });
  });
  it("the devnet deployment: an open mint policy, pools at the always-fail holder, Sundae's real order script", () => {
    const n = appFor<SundaeDeployment>("sundae", "Custom")!.network;
    expect(n.deployment.poolPolicy).toBe(mintingPolicyToId(scriptFromNative({ type: "all", scripts: [] })));
    expect(n.deployment.poolScript).toBe(payHash(refHolderAddress("Custom")));
    expect(n.poolAddress).toBe(refHolderAddress("Custom"));
    expect(n.deployment.orderScript).toBe(scripts.preprod.orderSpend.hash);
    for (const p of n.pools) expect(p.lpName).toMatch(/^[0-9a-f]{56}$/);
  });
  it("settings have help text and never a default value", () => {
    const fields = appFor("sundae", "Preprod")!.app.settings;
    expect(fields.map((f) => f.field)).toEqual(["pools", "maxSlippageBps", "maxProtocolFee", "maxOrderTtlMs"]);
    for (const f of fields) {
      expect(f.help.length).toBeGreaterThan(10);
      expect(Object.keys(f)).not.toContain("default");
    }
  });
});

describe("the SundaeSwap adapter script", () => {
  it("is the compiled adapter with the network's deployment applied (pool script, pool policy, order script)", () => {
    const v = blueprint.validators.find((x) => x.title === "apps/sundae.sundae.withdraw")!;
    const d = appFor<SundaeDeployment>("sundae", "Preprod")!.network.deployment;
    const want = applyDoubleCborEncoding(applyParamsToScript(v.compiledCode, [d.poolScript, d.poolPolicy, d.orderScript]));
    const pre = sundaeAdapter("Preprod");
    expect(pre.script).toEqual({ type: "PlutusV3", script: want });
    expect(pre.hash).toBe(validatorToScriptHash(pre.script));
    expect(pre.hash).not.toBe(sundaeAdapter("Custom").hash);
    expect(pre.rewardAddress.startsWith("stake_test1")).toBe(true);
  });
  it("the vault's app entry carries the adapter, Sundae's order script and the owners' settings", () => {
    const s = { pools: "any" as const, maxSlippageBps: 300n, maxProtocolFee: 1_000_000n, maxOrderTtlMs: 600_000n };
    const a = sundaeAppConfig("Preprod", s);
    expect(a.name).toBe("sundae");
    expect(a.adapter).toBe(sundaeAdapter("Preprod").hash);
    expect(a.orderScript).toBe(scripts.preprod.orderSpend.hash);
    expect(settingsFromData(a.settings)).toEqual(s);
  });
});

describe("SundaeSwap's order validator, bundled for cancels", () => {
  it("is the script the catalogue names on every network, and the fixture's", () => {
    expect(SUNDAE_ORDER_SCRIPT.type).toBe("PlutusV2");
    expect(validatorToScriptHash(SUNDAE_ORDER_SCRIPT)).toBe(appFor<SundaeDeployment>("sundae", "Preprod")!.network.deployment.orderScript);
    expect(validatorToScriptHash(SUNDAE_ORDER_SCRIPT)).toBe(appFor<SundaeDeployment>("sundae", "Custom")!.network.deployment.orderScript);
    expect(SUNDAE_ORDER_SCRIPT.script).toBe(applyDoubleCborEncoding(scripts.preprod.orderSpend.compiledCode));
  });
});
