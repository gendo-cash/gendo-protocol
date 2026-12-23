// A local evaluator for transactions that spend datum-hash UTxOs (a Minswap pot). Lucid's own local evaluator
// (0.6.5) hides the hash from the script: it strips the datum, then writes the resolved output with no datum at
// all, so a script reading the input's datum sees none and refuses a tx the ledger would accept. This is the
// same uplc call Lucid makes (Lucid loads the same wasm), with the resolved outputs written honestly.
import { CML, assetsToValue, type EvaluatorAdapter, utxoToTransactionInput, utxoToTransactionOutput, type UTxO } from "@lucid-evolution/lucid";
import * as UPLC from "@lucid-evolution/uplc";

const TAGS = ["spend", "mint", "publish", "withdraw", "vote", "propose"] as const;

function outputBytes(u: UTxO): Uint8Array {
  if (!u.datumHash) return utxoToTransactionOutput(u).to_cbor_bytes();
  const b = CML.TransactionOutputBuilder.new().with_address(CML.Address.from_bech32(u.address)).with_data(CML.DatumOption.new_hash(CML.DatumHash.from_hex(u.datumHash)));
  return b.next().with_value(assetsToValue(u.assets)).build().output().to_cbor_bytes();
}

export const datumHashEvaluator: EvaluatorAdapter = {
  name: "datum-hash",
  async evaluate({ tx, additionalUTxOs, context }) {
    const results = UPLC.eval_phase_two_raw(
      CML.Transaction.from_cbor_hex(tx).to_cbor_bytes(),
      additionalUTxOs.map((u) => utxoToTransactionInput(u).to_cbor_bytes()),
      additionalUTxOs.map(outputBytes),
      context.costModels.to_cbor_bytes(),
      context.protocolParameters.maxTxExSteps,
      context.protocolParameters.maxTxExMem,
      BigInt(context.slotConfig.zeroTime),
      BigInt(context.slotConfig.zeroSlot),
      context.slotConfig.slotLength,
    );
    return results.map((r: Uint8Array) => {
      const red = CML.LegacyRedeemer.from_cbor_bytes(r);
      return {
        ex_units: { mem: Number(red.ex_units().mem()), steps: Number(red.ex_units().steps()) },
        redeemer_index: Number(red.index()),
        redeemer_tag: TAGS[red.tag()] ?? "spend",
      };
    });
  },
};
