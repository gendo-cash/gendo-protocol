// The SundaeSwap adapter's deployment (what sdk/scripts/deploy-sundae-adapter.ts runs on
// preprod), on the emulator only: a reference copy at the always-fail holder, the stake
// registration withdraw-zero needs, and optionally the vote delegation to always-abstain.
import { beforeAll, describe, expect, it } from "vitest";
import { Data, type Emulator, type LucidEvolution, type TxSignBuilder } from "@lucid-evolution/lucid";
import { adapterStatus, deployAdapter } from "../../src/core/apps/sundae/deploy.js";
import { findAdapterRef, sundaeAdapter } from "../../src/core/apps/sundae/adapter.js";
import { refHolderAddress } from "../../src/core/vault.js";
import { emulatorWorld, signAndSubmit } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
const reward = () => sundaeAdapter("Custom").rewardAddress;
const registered = async (r: string) => !!(emulator as unknown as { chain: Record<string, { registeredStake: boolean } | undefined> }).chain[r]?.registeredStake;
const submit = async (tx: TxSignBuilder) => {
  await signAndSubmit(lucid, emulator, tx, [w.a]);
  return tx.toHash();
};

beforeAll(async () => {
  w = await emulatorWorld();
  ({ lucid, emulator } = w);
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
});

describe("deploying the SundaeSwap adapter (emulator)", () => {
  it("before: nothing published, not registered", async () => {
    const s = await adapterStatus(lucid, "Custom", registered);
    expect(s).toMatchObject({ hash: sundaeAdapter("Custom").hash, rewardAddress: reward(), registered: false });
    expect(s.ref).toBeUndefined();
  });

  it("publishes the reference copy at the always-fail holder and registers the stake credential", async () => {
    const r = await deployAdapter(lucid, "Custom", { registered, submit });
    expect(r.published).toMatch(/^[0-9a-f]{64}$/);
    expect(r.registered).toMatch(/^[0-9a-f]{64}$/);
    const ref = await findAdapterRef(lucid, "Custom");
    expect(ref?.address).toBe(refHolderAddress("Custom"));
    expect(r.ref).toBe(`${ref!.txHash}#${ref!.outputIndex}`);
    expect(await registered(reward())).toBe(true);
  });

  it("running it again changes nothing", async () => {
    const r = await deployAdapter(lucid, "Custom", { registered, submit });
    expect(r.published).toBeUndefined();
    expect(r.registered).toBeUndefined();
    expect((await lucid.utxosAt(refHolderAddress("Custom"))).filter((u) => u.scriptRef?.script === sundaeAdapter("Custom").script.script).length).toBe(1);
  });

  it("with abstain, delegates the credential's vote to always-abstain (the adapter allows that and nothing else)", async () => {
    const r = await deployAdapter(lucid, "Custom", { registered, submit, abstain: true });
    expect(r.abstained).toMatch(/^[0-9a-f]{64}$/);
    // The adapter's publish check really runs: no-confidence is refused.
    const ref = (await findAdapterRef(lucid, "Custom"))!;
    await expect(lucid.newTx().delegate.VoteToDRep(reward(), { __typename: "AlwaysNoConfidence" }, Data.void()).readFrom([ref]).complete()).rejects.toThrow(/failed script execution/);
  });
});
