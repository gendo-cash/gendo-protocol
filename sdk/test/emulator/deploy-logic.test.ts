// The shared scripts' deployment (sdk/scripts/deploy-logic.ts), run against the emulator only.
import { Emulator, Lucid } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import { findLogicRef, guardScript, logicRewardAddress, logicScript } from "../../src/core/index.js";
import { deployLogic, JUDGES, logicDeployment } from "../../src/node/deploy-logic.js";
import { ADA, party, signAndSubmit } from "../helpers.js";

describe("deploying the shared scripts (emulator)", () => {
  it("parks each one's reference copy at the always-fail holder and registers its stake credential, once", async () => {
    const funder = party(400n * ADA);
    const emulator = new Emulator([funder]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromPrivateKey(funder.privateKey);
    const submit = (tx: Parameters<typeof signAndSubmit>[2]) => signAndSubmit(lucid, emulator, tx, [funder]);
    for (const j of JUDGES) {
      expect(await logicDeployment(lucid, j)).toEqual({ ref: undefined, registered: false });
      const first = await deployLogic(lucid, j, submit);
      expect(first.txs).toHaveLength(2);
      const ref = await findLogicRef(lucid, "Custom", j);
      expect(ref?.scriptRef?.script).toBe((j === "guard" ? guardScript("Custom") : logicScript(j)).script);
      expect(first.ref).toEqual({ txHash: ref!.txHash, outputIndex: ref!.outputIndex });
      expect((await lucid.rewardAccountAt(logicRewardAddress("Custom", j))).registered).toBe(true);
      expect(await deployLogic(lucid, j, submit)).toEqual({ ref: first.ref, registered: true, txs: [] });
    }
  });

  it("delegates a script's vote to always-abstain only when asked, through its publish rule", async () => {
    const funder = party(200n * ADA);
    const emulator = new Emulator([funder]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromPrivateKey(funder.privateKey);
    const submit = (tx: Parameters<typeof signAndSubmit>[2]) => signAndSubmit(lucid, emulator, tx, [funder]);
    for (const j of ["pay", "guard"] as const) {
      const done = await deployLogic(lucid, j, submit, { abstain: true });
      expect(done.txs).toHaveLength(3);
      expect((await lucid.utxosByOutRef([{ txHash: done.txs[2]!, outputIndex: 0 }])).length).toBe(1); // the delegation landed
    }
  });
});
