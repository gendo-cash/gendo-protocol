import { Constr, Data, applyDoubleCborEncoding, applyParamsToScript, getAddressDetails, validatorToScriptHash } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import blueprint from "../../../onchain/plutus.json" with { type: "json" };
import { configFromData, configToData, outRefToData } from "../../src/core/data.js";
import { currentLogics, judgeHash, logicRedeemer, logicRewardAddress } from "../../src/core/logic.js";
import { guardHash, logicHashOf, makeVault, upgradeDelayMs } from "../../src/core/vault.js";

const seed = { txHash: "ab".repeat(32), outputIndex: 1 };
const code = (title: string) => blueprint.validators.find((v) => v.title === title)!;
const hashOf = (title: string, params: unknown[]) =>
  validatorToScriptHash({ type: "PlutusV3", script: applyDoubleCborEncoding(applyParamsToScript(code(title).compiledCode, params as never)) });

describe("the shared scripts", () => {
  it("are the blueprint's three logics, which a new config names", () => {
    for (const g of ["pay", "trade", "owner"] as const) expect(logicHashOf(g)).toBe(code(`logic.${g}.withdraw`).hash);
    expect(currentLogics()).toEqual([logicHashOf("pay"), logicHashOf("trade"), logicHashOf("owner")]);
  });

  it("include the guard, applied to the network's upgrade delay", () => {
    expect(upgradeDelayMs("Preprod")).toBe(172_800_000n);
    expect(guardHash("Preprod")).toBe(hashOf("guard.guard.withdraw", [172_800_000n]));
    expect(guardHash("Custom")).not.toBe(guardHash("Preprod"));
  });

  it("are pinned by no vault: the forwarder gets the seed and the guard only, so switching logics keeps its address", () => {
    const v = makeVault("Preprod", seed);
    expect(v.hash).toBe(hashOf("vault.vault.spend", [outRefToData(seed.txHash, seed.outputIndex), guardHash("Preprod")]));
  });

  it("each run by a zero withdrawal from its script reward account, naming the vault", () => {
    for (const j of ["pay", "trade", "owner", "guard"] as const) {
      const d = getAddressDetails(logicRewardAddress("Preprod", j));
      expect(d.type).toBe("Reward");
      expect(d.networkId).toBe(0);
      expect(d.stakeCredential).toEqual({ type: "Script", hash: judgeHash("Preprod", j) });
    }
    const r = Data.from(logicRedeemer("cd".repeat(28))) as Constr<Data>;
    expect(r).toBeInstanceOf(Constr);
    expect(r.index).toBe(0);
    expect(r.fields).toEqual(["cd".repeat(28)]);
  });

  it("are named in the config's frozen prefix, with any switch waiting", () => {
    const base = { owners: ["aa".repeat(28)], threshold: 1n, paused: false, maxTxValidityMs: 600_000n, apps: [], holdMs: 0n };
    const c = { ...base, logics: currentLogics(), pending: { logics: ["dd".repeat(28)], after: 5n } };
    const d = Data.from(configToData(c)) as Constr<Data>;
    expect(d.fields.slice(0, 4)).toEqual([currentLogics(), new Constr(0, [new Constr(0, [["dd".repeat(28)], 5n])]), base.owners, 1n]);
    expect(configFromData(configToData(c))).toEqual(c);
    expect(configFromData(configToData(base))).toEqual({ ...base, logics: currentLogics() });
  });
});
