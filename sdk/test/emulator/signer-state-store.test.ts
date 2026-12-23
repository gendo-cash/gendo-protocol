// The signer keeps its counters and intent table in a store it is given (the server's database), saved
// before the witness leaves; a signer made again on the same store remembers what it signed.
import { describe, expect, it } from "vitest";
import { buildAgentSpend } from "../../src/core/agent.js";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import * as owner from "../../src/core/owner.js";
import { createSigner, policyFromAllowance } from "../../src/node/signer/core.js";
import { emptyState, type SignerState, type SignerStateStore } from "../../src/node/signer/state.js";
import { ADA, collateralOf, emulatorWorld, signAndSubmit } from "../helpers.js";

describe("signer state store", async () => {
  const w = await emulatorWorld();
  const { lucid, emulator } = w;
  const HOUR = 3_600_000n;
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: HOUR, apps: [], holdMs: 0n });
  const vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await signAndSubmit(lucid, emulator, await owner.fundTreasury(lucid, vault, { lovelace: 300n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault),
    { agent: w.agent.pkh, destinations: [w.payee.address], caps: [{ policy: "", name: "", windowCap: 20n * ADA, txCap: 10n * ADA }],
      periodMs: 24n * HOUR, windowStart: now - 120_000n, expiresAt: now + 30n * 24n * HOUR, maxFee: 2n * ADA, fund: { lovelace: 100n * ADA } },
    [w.a.pkh], { fromTreasury: await treasuryUtxos(lucid, vault) });
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
  const al = await readAllowance(lucid, vault, g.unit);
  const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: lucid.slotToUnixTime(1) - lucid.slotToUnixTime(0) };
  const policy = policyFromAllowance({ datum: al.datum, unit: g.unit, vault, network: "Custom", slot });
  const spend = async (id: string, ada: bigint) => {
    const collateral = await collateralOf(lucid, w.agent);
    lucid.selectWallet.fromAddress(w.agent.address, [collateral]);
    return (await buildAgentSpend({ lucid, vault, collateral, config: await readConfig(lucid, vault), allowance: al, now: emulator.now(),
      payments: [{ to: w.payee.address, assets: { lovelace: ada * ADA } }], intentId: id, purpose: "p", skipPreflight: true })).tx.toCBOR();
  };
  let saved: SignerState = emptyState();
  const events: string[] = [];
  const store: SignerStateStore = {
    load: () => (events.push("load"), structuredClone(saved)),
    save: (s) => void (events.push("save"), (saved = structuredClone(s))),
  };

  it("loads once, and saves the intent before the witness is handed out", async () => {
    const signer = createSigner({ privateKey: w.agent.privateKey, policy, stateStore: store, now: () => emulator.now() });
    expect(events).toEqual(["load"]);
    const witness = signer.sign(await spend("INV-1", 3n)).then((x) => (events.push("witness"), x));
    await witness;
    expect(events).toEqual(["load", "save", "witness"]);
    expect(Object.keys(saved.intents)).toEqual(["INV-1"]);
    expect(saved.signed[0]!.assets.lovelace).toBeGreaterThan(3n * ADA);
  });

  it("a signer made again on the same store refuses a different tx for an intent it signed", async () => {
    const again = createSigner({ privateKey: w.agent.privateKey, policy, stateStore: store, now: () => emulator.now() });
    await expect(again.sign(await spend("INV-1", 4n))).rejects.toThrow(/^signer refused: an earlier tx/);
  });
});
