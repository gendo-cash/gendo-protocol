// One click: one owner signature creates the vault, funds its agent's allowance and gives the
// agent collateral. The agent can pay at once; anyone it pays goes through the 2-minute hold.
import { beforeAll, describe, expect, it } from "vitest";
import { Data, type LucidEvolution } from "@lucid-evolution/lucid";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig } from "../../src/core/chain.js";
import { creationOf } from "../../src/core/creation.js";
import { allowanceToData, configToData, mintRedeemer, type AllowanceDatum } from "../../src/core/data.js";
import { heldOutputs } from "../../src/core/hold.js";
import * as owner from "../../src/core/owner.js";
import { minswapAppConfig } from "../../src/core/apps/minswap/adapter.js";
import { allowanceName, makeVault } from "../../src/core/vault.js";
import { withLogic } from "../../src/core/logic.js";
import { ADA, collateralOf, emulatorWorld, party, signAndSubmit } from "../helpers.js";
import { blindEvaluator } from "../yaci/attacker.js"; // builds without running the scripts

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
const agent = party(0n); // a fresh key with nothing on it, as the one-click flow makes

beforeAll(async () => {
  w = await emulatorWorld();
  lucid = w.lucid;
});

describe("createWallet (emulator)", () => {
  it("creation_check_accepts_wallet: the server's check reads one allowance and a one-owner config with the hold", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const { tx, vault, allowanceUnit } = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund: 25n * ADA, now: w.emulator.now() });
    const c = creationOf(tx.toCBOR(), "Custom");
    expect(c.vault.hash).toBe(vault.hash);
    expect(c.config).toMatchObject({ owners: [w.a.pkh], threshold: 1n, holdMs: 120_000n, maxTxValidityMs: 120_000n, apps: [] });
    expect(c.allowances).toHaveLength(1);
    expect(c.allowances[0]!.unit).toBe(allowanceUnit);
    expect(c.allowances[0]!.datum).toMatchObject({ agent: agent.pkh, destinations: [], caps: [{ policy: "", name: "", windowCap: 25n * ADA, txCap: 25n * ADA }], maxFee: 2n * ADA });
    expect(c.allowances[0]!.lovelace).toBeGreaterThanOrEqual(25n * ADA);
    expect(c.treasuryLovelace).toBe(0n);
  });

  it("weekly_budget_and_given_seed: a budget per week, on the seed the app chose (so it knows the wallet before it builds)", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const seed = await owner.walletSeed(lucid);
    const { tx, vault } = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund: 50n * ADA, now: w.emulator.now(), periodMs: 604_800_000n, seed });
    expect(vault.hash).toBe(makeVault("Custom", { txHash: seed.txHash, outputIndex: seed.outputIndex }).hash);
    const c = creationOf(tx.toCBOR(), "Custom");
    expect(c.allowances[0]!.datum).toMatchObject({ periodMs: 604_800_000n, caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 50n * ADA }] });
  });

  it("whole_budget_spendable: the budget's deposit is put in on top of the budget", async () => {
    const { tx, vault, allowanceUnit } = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund: 20n * ADA, now: w.emulator.now() });
    await signAndSubmit(lucid, w.emulator, tx, [w.a]);
    const al = await readAllowance(lucid, vault, allowanceUnit);
    expect(al.utxo.assets.lovelace).toBe(20n * ADA + owner.budgetDeposit(lucid, vault, allowanceUnit, al.utxo.datum!));
  });

  it("apps_on_at_creation: one signature makes a wallet with Minswap on and its agent allowed to use it", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const minswap = minswapAppConfig("Custom", { pools: "any", maxSlippageBps: 100n, maxBatcherFee: 2_000_000n, maxOrderTtlMs: 86_400_000n, maxCancelTip: 500_000n });
    const { tx, vault, allowanceUnit } = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund: 20n * ADA, now: w.emulator.now(), periodMs: 604_800_000n, apps: [minswap] });
    expect(creationOf(tx.toCBOR(), "Custom").config.apps).toEqual([minswap]);
    await signAndSubmit(lucid, w.emulator, tx, [w.a]);
    expect((await readConfig(lucid, vault)).config.apps).toEqual([minswap]);
    expect((await readAllowance(lucid, vault, allowanceUnit)).datum.apps).toEqual(["minswap"]);
  });

  it("one_tx_makes_a_working_wallet: one signature, then the agent pays a stranger through a hold", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const { tx, vault, allowanceUnit } = await owner.createWallet(lucid, { owner: w.a.pkh, agent: agent.pkh, fund: 25n * ADA, now: w.emulator.now() });
    await signAndSubmit(lucid, w.emulator, tx, [w.a]);
    w.emulator.awaitBlock(3); // an agent's lower bound is a minute back; this emulator is younger than that
    const collateral = await collateralOf(lucid, agent);
    expect(collateral.assets).toEqual({ lovelace: 5n * ADA }); // collateral only: never spent, holds pay their own release
    lucid.selectWallet.fromAddress(agent.address, [collateral]);
    const built = await buildAgentSpend({
      lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: await readAllowance(lucid, vault, allowanceUnit), now: w.emulator.now(),
      payments: [{ to: w.stranger.address, assets: { lovelace: 3n * ADA } }], intentId: crypto.randomUUID(), purpose: "first payment",
    });
    await signAndSubmit(lucid, w.emulator, built.tx, [agent]);
    expect(heldOutputs(await lucid.utxosAt(vault.address), vault).map((h) => h.utxo.txHash)).toEqual([built.tx.toHash()]);
  });

  it("creation_check_rejects_extra_vault_output", async () => {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const seed = (await lucid.wallet().getUtxos()).find((u) => Object.keys(u.assets).length === 1)!;
    const vault = makeVault("Custom", { txHash: seed.txHash, outputIndex: seed.outputIndex });
    const cfg = { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 120_000n, apps: [], holdMs: 120_000n };
    const tx = await withLogic(lucid.newTx(), vault, "owner").collectFrom([seed])
      .mintAssets({ [vault.configUnit]: 1n }, mintRedeemer("InitConfig")).attach.MintingPolicy(vault.script)
      .pay.ToContract(vault.address, { kind: "inline", value: configToData(cfg) }, { lovelace: 2n * ADA, [vault.configUnit]: 1n })
      .pay.ToContract(vault.address, { kind: "inline", value: Data.to(42n) }, { lovelace: 2n * ADA })
      .complete({ evaluator: blindEvaluator, setCollateral: 4n * ADA });
    expect(() => creationOf(tx.toCBOR(), "Custom")).toThrow(/unexpected output at the vault/);
  });

  /** A creation minting one allowance for `agentKey`, its token at the vault or (`misplaced`) back at the creator. */
  async function creationWith(agentKey: string, misplaced = false) {
    lucid.selectWallet.fromPrivateKey(w.a.privateKey);
    const seed = (await lucid.wallet().getUtxos()).find((u) => Object.keys(u.assets).length === 1)!;
    const ref = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const vault = makeVault("Custom", ref);
    const unit = vault.hash + allowanceName(ref);
    const cfg = { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 120_000n, apps: [], holdMs: 120_000n };
    const now = BigInt(w.emulator.now());
    const d: AllowanceDatum = {
      agent: agentKey, destinations: [], caps: [{ policy: "", name: "", windowCap: 5n * ADA, txCap: 5n * ADA }], spent: [0n],
      windowStart: now, periodMs: 86_400_000n, expiresAt: now + 86_400_000n, maxFee: 2n * ADA, apps: [], reinvest: false,
    };
    const b = withLogic(lucid.newTx(), vault, "owner").collectFrom([seed])
      .mintAssets({ [vault.configUnit]: 1n, [unit]: 1n }, mintRedeemer("InitConfig")).attach.MintingPolicy(vault.script)
      .pay.ToContract(vault.address, { kind: "inline", value: configToData(cfg) }, { lovelace: 2n * ADA, [vault.configUnit]: 1n });
    const out = misplaced
      ? b.pay.ToAddress(w.a.address, { lovelace: 7n * ADA, [unit]: 1n })
      : b.pay.ToContract(vault.address, { kind: "inline", value: allowanceToData(d) }, { lovelace: 7n * ADA, [unit]: 1n });
    return (await out.addSignerKey(w.a.pkh).complete({ evaluator: blindEvaluator, setCollateral: 4n * ADA })).toCBOR();
  }

  it("creation_check_rejects_owner_as_agent: an allowance whose agent is the owner", async () => {
    const cbor = await creationWith(w.a.pkh);
    expect(() => creationOf(cbor, "Custom")).toThrow(/roles must be disjoint/);
  });

  it("creation_check_rejects_misplaced_allowance: a minted allowance token outside the vault", async () => {
    const cbor = await creationWith(agent.pkh, true);
    expect(() => creationOf(cbor, "Custom")).toThrow(/token leaves the vault/);
  });
});
