// Reading held payments off the vault's UTxOs, and telling a genuine one (made by an
// agent's AgentSpend) from a deposit anyone could make with a HeldDatum.
import { describe, expect, it } from "vitest";
import { Data, type UTxO } from "@lucid-evolution/lucid";
import { toPlutusAddress } from "../../src/core/address.js";
import { allowanceName, makeVault } from "../../src/core/vault.js";
import { heldToData, type HeldDatum } from "../../src/core/data.js";
import { heldOutputs, isGenuineHeld } from "../../src/core/hold.js";

const vault = makeVault("Custom", { txHash: "aa".repeat(32), outputIndex: 0 });
const token = allowanceName({ txHash: "bb".repeat(32), outputIndex: 1 });
const payee = "addr_test1vzm6vk2qlmkfqdq45u9pn6lkkzzz8p9qlvvtz94tu6atctcnyr46d";
const datum: HeldDatum = { payee: toPlutusAddress(payee), releaseAfter: 1_000n, agent: "cc".repeat(28), allowance: token, intentHash: "dd".repeat(32), releaseFee: 500_000n };
let n = 0;
const utxo = (u: Partial<UTxO>): UTxO => ({ txHash: "ee".repeat(32), outputIndex: n++, address: vault.address, assets: { lovelace: 2_000_000n }, datum: null, ...u });

describe("heldOutputs", () => {
  it("keeps only token-free vault UTxOs carrying a HeldDatum", () => {
    const held = utxo({ datum: heldToData(datum) });
    const all = [
      held,
      utxo({}), // treasury: no datum
      utxo({ datum: Data.to(42n) }), // some other datum
      utxo({ datum: heldToData(datum), assets: { lovelace: 2_000_000n, [vault.hash + token]: 1n } }), // carries a vault token
      utxo({ datum: heldToData(datum), address: payee }), // not at the vault
    ];
    expect(heldOutputs(all, vault)).toEqual([{ utxo: held, datum }]);
  });
});

describe("isGenuineHeld", () => {
  const held = { utxo: utxo({ datum: heldToData(datum) }), datum };
  const allowanceInput = { address: vault.address, unit: vault.hash + token };

  it("is genuine when its creating tx spent that allowance with AgentSpend", () =>
    expect(isGenuineHeld(held, { hash: held.utxo.txHash, inputs: [allowanceInput], redeemers: ["spend:AgentSpend"] }, vault)).toBe(true));

  it("is not genuine when the tx described isn't the one that created it", () =>
    expect(isGenuineHeld(held, { hash: "ab".repeat(32), inputs: [allowanceInput], redeemers: ["spend:AgentSpend"] }, vault)).toBe(false));

  it("forged_held_is_not_genuine: a stranger's own deposit with a HeldDatum", () =>
    expect(isGenuineHeld(held, { hash: held.utxo.txHash, inputs: [{ address: payee }], redeemers: [] }, vault)).toBe(false));

  it("is not genuine when another allowance or another redeemer made it", () => {
    const other = { address: vault.address, unit: vault.hash + allowanceName({ txHash: "bb".repeat(32), outputIndex: 2 }) };
    expect(isGenuineHeld(held, { hash: held.utxo.txHash, inputs: [other], redeemers: ["spend:AgentSpend"] }, vault)).toBe(false);
    expect(isGenuineHeld(held, { hash: held.utxo.txHash, inputs: [allowanceInput], redeemers: ["spend:OwnerManage"] }, vault)).toBe(false);
  });
});
