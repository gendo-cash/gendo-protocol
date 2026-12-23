import { CML, type LucidEvolution, type UTxO } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import { awaitSettled, txHashOf } from "../../src/core/chain.js";

const scriptAddress = (byte: string) => CML.EnterpriseAddress.new(0, CML.Credential.new_script(CML.ScriptHash.from_hex(byte.repeat(28)))).to_address();
const vault = scriptAddress("05");
const orders = scriptAddress("06");
const spentTx = "aa".repeat(32);

function trade(): string {
  const inputs = CML.TransactionInputList.new();
  inputs.add(CML.TransactionInput.new(CML.TransactionHash.from_hex(spentTx), 0n));
  const outputs = CML.TransactionOutputList.new();
  for (const to of [orders, vault]) outputs.add(CML.TransactionOutput.new(to, CML.Value.from_coin(2_000_000n)));
  return CML.Transaction.new(CML.TransactionBody.new(inputs, outputs, 200_000n), CML.TransactionWitnessSet.new(), true).to_cbor_hex();
}

const chainShowing = (at: Record<string, { txHash: string; outputIndex: number }[]>) =>
  ({ awaitTx: async () => true, config: () => ({ network: "Custom" }), utxosAt: async (a: string) => (at[a] ?? []) as UTxO[] }) as unknown as LucidEvolution;

describe("awaitSettled", () => {
  const cbor = trade();
  const landed = { txHash: txHashOf(cbor), outputIndex: 1 };
  const wallet = vault.to_bech32();

  it("an order filled in the same block doesn't hold up a trade that only waits for its wallet", async () => {
    await expect(awaitSettled(chainShowing({ [wallet]: [landed] }), cbor, 50, [wallet])).resolves.toBe(landed.txHash);
  });
  it("still waits while the wallet lists the coin the trade spent", async () => {
    const stale = chainShowing({ [wallet]: [landed, { txHash: spentTx, outputIndex: 0 }] });
    await expect(awaitSettled(stale, cbor, 50, [wallet])).rejects.toThrow(/did not settle/);
  });
  it("waits for every address paid when none is named", async () => {
    await expect(awaitSettled(chainShowing({ [wallet]: [landed] }), cbor, 50)).rejects.toThrow(/did not settle/);
  });
});
