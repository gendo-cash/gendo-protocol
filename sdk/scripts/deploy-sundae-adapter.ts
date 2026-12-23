// Puts the SundaeSwap adapter on preprod, idempotent (the steps are in src/core/apps/sundae/deploy.ts):
//  - publishes the adapter as a reference script at the vault's always-fail holder (its ADA is locked for good);
//  - registers the adapter's stake credential (withdraw-zero needs it; the 2 ADA deposit can't be reclaimed);
//  - with --abstain, also delegates the credential's vote to always-abstain (the only delegation the adapter allows).
// Prints the reference script's out ref for the catalogue's `adapterRef`. Without --go it only reports.
// Usage: set -a && source .env && set +a && npx tsx sdk/scripts/deploy-sundae-adapter.ts [--go] [--abstain]
import { readFileSync } from "node:fs";
import type { LucidEvolution, TxSignBuilder } from "@lucid-evolution/lucid";
import { sundaeNetwork } from "../src/core/apps/sundae/adapter.js";
import { adapterStatus, deployAdapter } from "../src/core/apps/sundae/deploy.js";
import { findPool } from "../src/core/apps/sundae/trade.js";
import { connect, providerFromEnv } from "../src/core/provider.js";

const go = process.argv.includes("--go");
const abstain = process.argv.includes("--abstain");
const cfg = providerFromEnv();
if (cfg.network !== "Preprod") throw new Error("preprod only: set VAULT_NETWORK=Preprod");
const keyPath = process.env.FUNDER_KEY ?? "";
if (!keyPath) throw new Error("FUNDER_KEY (path to the funded preprod key file) is required");

const lucid: LucidEvolution = await connect(cfg);
lucid.selectWallet.fromPrivateKey(readFileSync(keyPath, "utf8").trim());
const registered = async (reward: string) =>
  !!((await (await fetch(`${cfg.blockfrostUrl}/accounts/${reward}`, { headers: { project_id: cfg.blockfrostProjectId! } })).json()) as { registered?: boolean }).registered;

const funds = (await lucid.wallet().getUtxos()).reduce((n, u) => n + u.assets.lovelace!, 0n);
console.log(`funder: ${await lucid.wallet().address()} holds ${Number(funds) / 1e6} tADA`);
for (const p of sundaeNetwork("Preprod").pools) {
  const { pool } = await findPool(lucid, p.lpName);
  console.log(`pool ${p.label}: genuine (${pool.identifier})`);
}
const s = await adapterStatus(lucid, "Preprod", registered);
console.log(`adapter: ${s.hash} (${s.rewardAddress})`);
console.log(`reference script: ${s.ref ? `already at ${s.ref.txHash}#${s.ref.outputIndex}` : "not published"}`);
console.log(`stake credential: ${s.registered ? "registered" : "not registered"}`);
if (!go) {
  console.log(`dry run: pass --go to publish and register${abstain ? " (and delegate the vote to always-abstain)" : ""}`);
  process.exit(0);
}

const submit = async (tx: TxSignBuilder) => {
  const hash = await (await tx.sign.withWallet().complete()).submit();
  await lucid.awaitTx(hash);
  return hash;
};
const r = await deployAdapter(lucid, "Preprod", { registered, submit, abstain });
if (r.published) console.log(`reference script published: ${r.ref}`);
if (r.registered) console.log(`stake credential registered: ${r.registered}`);
if (r.abstained) console.log(`vote delegated to always-abstain: ${r.abstained}`);
console.log(`adapterRef for the catalogue: ${r.ref}`);
