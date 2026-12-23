// Puts the shared scripts on preprod, idempotent (sdk/src/node/deploy-logic.ts): the three logics and the guard.
// For each: its reference copy at the vault's always-fail holder (its ADA locked for good) and its stake
// credential's registration (2 tADA, which stays). --abstain also delegates each one's vote to always-abstain.
// Prints the reference copies' out refs for LOGIC_REFS (sdk/src/core/logic.ts). Without --go it only reports.
// Usage: set -a && source .env && set +a && npx tsx sdk/scripts/deploy-logic.ts [--go] [--abstain]
import { readFileSync } from "node:fs";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { judgeHash, logicRewardAddress } from "../src/core/logic.js";
import { awaitSettled } from "../src/core/chain.js";
import { connect, providerFromEnv } from "../src/core/provider.js";
import { deployLogic, JUDGES, logicDeployment } from "../src/node/deploy-logic.js";

const go = process.argv.includes("--go");
const abstain = process.argv.includes("--abstain");
const cfg = providerFromEnv();
if (cfg.network !== "Preprod") throw new Error("preprod only: set VAULT_NETWORK=Preprod");
const keyPath = process.env.FUNDER_KEY ?? "";
if (!keyPath) throw new Error("FUNDER_KEY (path to the funded preprod key file) is required");

const lucid: LucidEvolution = await connect(cfg);
lucid.selectWallet.fromPrivateKey(readFileSync(keyPath, "utf8").trim());
const funds = (await lucid.wallet().getUtxos()).reduce((n, u) => n + u.assets.lovelace!, 0n);
console.log(`funder: ${await lucid.wallet().address()} holds ${Number(funds) / 1e6} tADA`);
const refs: string[] = [];
for (const j of JUDGES) {
  const now = await logicDeployment(lucid, j);
  console.log(`${j}: ${judgeHash("Preprod", j)} (${logicRewardAddress("Preprod", j)})`);
  console.log(`  reference copy: ${now.ref ? `already at ${now.ref.txHash}#${now.ref.outputIndex}` : "not published"}; stake credential: ${now.registered ? "registered" : "not registered"}`);
  if (!go) continue;
  const done = await deployLogic(lucid, j, async (tx) => {
    const signed = await tx.sign.withWallet().complete();
    const hash = await signed.submit();
    await lucid.awaitTx(hash);
    await awaitSettled(lucid, signed.toCBOR());
    return hash;
  }, { abstain });
  for (const h of done.txs) console.log(`  submitted ${h}`);
  refs.push(`${j}: { txHash: "${done.ref.txHash}", outputIndex: ${done.ref.outputIndex} }`);
}
if (!go) console.log("dry run: pass --go to publish and register");
else console.log(`LOGIC_REFS.Preprod: { ${refs.join(", ")} }`);
