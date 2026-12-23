// An emulator world ready for SundaeSwap trades: a 2-of-3 vault with SundaeSwap enabled, a
// devnet-style fixture pool (the catalogue's Custom deployment: pool NFT under the open mint
// policy, pool at the always-fail holder), the adapter's stake credential registered, and an
// agent granted SundaeSwap. Shaped as onchain/lib/apps/sundae/fixtures.ak (scaled down to fit
// the emulator's wallets): the pool holds protocol fees on top of its ADA reserve, and its bid
// and ask fees differ, so reading the wrong reserve or fee gives a different floor.
import { scriptFromNative, type Emulator, type LucidEvolution } from "@lucid-evolution/lucid";
import { SUNDAE_DEVNET_IDENT } from "../src/core/apps/catalogue.js";
import { findAdapterRef, sundaeAdapter, sundaeAppConfig, sundaeNetwork } from "../src/core/apps/sundae/adapter.js";
import { poolDatumToData, type SundaePool, type SundaeSettings } from "../src/core/apps/sundae/data.js";
import { POOL_NFT_PREFIX } from "../src/core/apps/sundae/trade.js";
import { readAllowance, readConfig } from "../src/core/chain.js";
import * as owner from "../src/core/owner.js";
import { refHolderAddress, type Vault } from "../src/core/vault.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "./helpers.js";

export const HOUR = 3_600_000n;
export const RESERVE_A = 1_000_000_000n;
export const RESERVE_B = 2_000_000_000n;
export const PROTOCOL_FEES = 10_000_000n;
export const BID_FEE = 100n;
export const ASK_FEE = 30n;
export const SDEV = sundaeNetwork("Custom");
export const TEST_UNIT = SDEV.deployment.poolPolicy + "54455354";

/** A fixture pool ADA / (devnet policy + `tokenHex`) with this ident, as genuine as the devnet's. */
export async function mintSundaePool(lucid: LucidEvolution, emulator: Emulator, signer: { privateKey: string }, ident: string, tokenHex = "54455354", over: Partial<SundaePool> = {}, reserves = { a: RESERVE_A, b: RESERVE_B }) {
  const P = SDEV.deployment.poolPolicy;
  const nft = P + POOL_NFT_PREFIX + ident;
  const pool: SundaePool = { identifier: ident, assetA: { policy: "", name: "" }, assetB: { policy: P, name: tokenHex }, circulatingLp: 1_000_000n, bidFee: BID_FEE, askFee: ASK_FEE, marketOpen: 0n, protocolFees: PROTOCOL_FEES, ...over };
  const tx = await lucid
    .newTx()
    .mintAssets({ [nft]: 1n, [P + tokenHex]: reserves.b + 1_000_000n })
    // The rest to the signer on its own, so its change stays pure ADA (seeds need it).
    .pay.ToAddress(await lucid.wallet().address(), { lovelace: 2_000_000n, [P + tokenHex]: 1_000_000n })
    .attach.MintingPolicy(scriptFromNative({ type: "all", scripts: [] }))
    .pay.ToContract(SDEV.poolAddress, { kind: "inline", value: poolDatumToData(pool) }, { lovelace: reserves.a + pool.protocolFees, [nft]: 1n, [P + tokenHex]: reserves.b })
    .complete();
  await signAndSubmit(lucid, emulator, tx, [signer]);
  return pool;
}

export async function sundaeWorld(settings: SundaeSettings, opts: { register?: boolean } = {}, grantOver: Partial<owner.Grant> = {}) {
  const w = await emulatorWorld();
  const { lucid, emulator } = w;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh, w.b.pkh, w.c.pkh], threshold: 2n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
  const vault: Vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await mintSundaePool(lucid, emulator, w.a, SUNDAE_DEVNET_IDENT);
  if (opts.register !== false) {
    // The adapter rides by reference, as on preprod.
    await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddressWithData(refHolderAddress("Custom"), undefined, { lovelace: 0n }, sundaeAdapter("Custom").script).complete(), [w.a]);
    await signAndSubmit(lucid, emulator, await lucid.newTx().register.Stake(sundaeAdapter("Custom").rewardAddress).complete(), [w.a]);
  }
  await signAndSubmit(lucid, emulator, await owner.enableApp(lucid, vault, await readConfig(lucid, vault), sundaeAppConfig("Custom", settings), [w.a.pkh, w.b.pkh]), [w.a, w.b]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 100n * ADA, txCap: 60n * ADA }, { policy: SDEV.deployment.poolPolicy, name: "54455354", windowCap: 1_000_000n, txCap: 1_000_000n }],
    periodMs: 86_400_000n, windowStart: now - HOUR, expiresAt: now + 30n * 86_400_000n, maxFee: 1_500_000n, fund: { lovelace: 90n * ADA, [TEST_UNIT]: 500_000n }, apps: ["sundae"], ...grantOver,
  }, [w.a.pkh, w.b.pkh]);
  await signAndSubmit(lucid, emulator, g.tx, [w.a, w.b]);
  const unit = g.unit;
  const adapterRef = await findAdapterRef(lucid, "Custom");
  /** What buildAgentTrade needs, as the agent (selects the agent's collateral as the wallet). */
  const agentCtx = async () => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    return { lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, unit), now: emulator.now(), adapterRef };
  };
  return { ...w, lucid: lucid as LucidEvolution, emulator: emulator as Emulator, vault, unit, agentCtx, adapterRef };
}
