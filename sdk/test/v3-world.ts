// Version-3 vaults (holds, before the shared contract) in the emulator, built the way the v3 code
// built them: today's six-field config and allowances, the single 9.5 KB validator, no logic withdrawal.
import type { Emulator, LucidEvolution, UTxO } from "@lucid-evolution/lucid";
import { toPlutusAddress } from "../src/core/address.js";
import { mintRedeemer, type ConfigDatum } from "../src/core/data.js";
import { allowanceToDataV3, configToDataV3, makeVaultV3 } from "../src/core/legacy.js";
import { allowanceName, type Vault } from "../src/core/vault.js";
import { ADA, signAndSubmit, type Party } from "./helpers.js";

const HOUR = 3_600_000n;
const pureAda = async (lucid: LucidEvolution) => (await lucid.wallet().getUtxos()).find((u) => Object.keys(u.assets).length === 1)!;

export const v3Config = (owners: string[], threshold: bigint): ConfigDatum => ({ owners, threshold, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 120_000n });

export async function createV3Vault(lucid: LucidEvolution, emulator: Emulator, creator: Party, owners: string[], threshold: bigint, treasury: bigint): Promise<Vault> {
  lucid.selectWallet.fromPrivateKey(creator.privateKey);
  const seed = await pureAda(lucid);
  const vault = makeVaultV3("Custom", { txHash: seed.txHash, outputIndex: seed.outputIndex });
  const tx = await lucid
    .newTx()
    .collectFrom([seed])
    .mintAssets({ [vault.configUnit]: 1n }, mintRedeemer("InitConfig"))
    .attach.MintingPolicy(vault.script)
    .pay.ToContract(vault.address, { kind: "inline", value: configToDataV3(v3Config(owners, threshold)) }, { lovelace: 2n * ADA, [vault.configUnit]: 1n })
    .pay.ToAddress(vault.address, { lovelace: treasury })
    .complete();
  await signAndSubmit(lucid, emulator, tx, [creator]);
  return vault;
}

export async function grantV3(lucid: LucidEvolution, emulator: Emulator, vault: Vault, proposer: Party, signers: Party[], agent: string, payee: string, fund: bigint): Promise<string> {
  lucid.selectWallet.fromPrivateKey(proposer.privateKey);
  const seed = await pureAda(lucid);
  const config = (await lucid.utxosAt(vault.address)).find((u) => (u.assets[vault.configUnit] ?? 0n) > 0n) as UTxO;
  const unit = vault.hash + allowanceName({ txHash: seed.txHash, outputIndex: seed.outputIndex });
  const now = BigInt(emulator.now());
  const datum = allowanceToDataV3({ agent, destinations: [toPlutusAddress(payee)], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 20n * ADA }], spent: [0n], windowStart: now - HOUR, periodMs: 86_400_000n, expiresAt: now + 30n * 86_400_000n, maxFee: 1_000_000n, apps: [], reinvest: false });
  let b = lucid.newTx().collectFrom([seed]).readFrom([config]).mintAssets({ [unit]: 1n }, mintRedeemer("ManageAllowances")).attach.MintingPolicy(vault.script).pay.ToContract(vault.address, { kind: "inline", value: datum }, { lovelace: fund, [unit]: 1n });
  for (const s of signers) b = b.addSignerKey(s.pkh);
  await signAndSubmit(lucid, emulator, await b.complete(), signers);
  return unit;
}
