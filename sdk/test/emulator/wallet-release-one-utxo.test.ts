// A one-click agent's fee funds are a single UTxO (its collateral). Releasing must still work: that one
// UTxO pays the fee and comes back as change, and also stands as the release's collateral.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Emulator, LucidEvolution } from "@lucid-evolution/lucid";
import { readAllowance, readConfig, treasuryUtxos } from "../../src/core/chain.js";
import type { ChainQuery } from "../../src/core/idempotency.js";
import * as owner from "../../src/core/owner.js";
import type { Vault } from "../../src/core/vault.js";
import { releaseMatured, sessionFromParts, walletPay, type AgentSession } from "../../src/node/session.js";
import { createSigner, policyFromAllowance } from "../../src/node/signer/core.js";
import { ADA, emulatorWorld, signAndSubmit } from "../helpers.js";

let w: Awaited<ReturnType<typeof emulatorWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
let s: AgentSession;

beforeAll(async () => {
  w = await emulatorWorld(); // the agent holds one 5 ADA UTxO
  ({ lucid, emulator } = w);
  vi.spyOn(Date, "now").mockImplementation(() => emulator.now());
  lucid.selectWallet.fromPrivateKey(w.a.privateKey);
  const created = await owner.createVault(lucid, { owners: [w.a.pkh], threshold: 1n, paused: false, maxTxValidityMs: 600_000n, apps: [], holdMs: 120_000n });
  vault = created.vault;
  await signAndSubmit(lucid, emulator, created.tx, [w.a]);
  await signAndSubmit(lucid, emulator, await owner.fundTreasury(lucid, vault, { lovelace: 100n * ADA }), [w.a]);
  const now = BigInt(emulator.now());
  const g = await owner.grantAllowance(lucid, vault, await readConfig(lucid, vault), {
    agent: w.agent.pkh, destinations: [], caps: [{ policy: "", name: "", windowCap: 50n * ADA, txCap: 50n * ADA }],
    periodMs: 86_400_000n, windowStart: now - 3_600_000n, expiresAt: now + 30n * 86_400_000n, maxFee: 2n * ADA, fund: { lovelace: 60n * ADA },
  }, [w.a.pkh], { fromTreasury: await treasuryUtxos(lucid, vault) });
  await signAndSubmit(lucid, emulator, g.tx, [w.a]);
  const q: ChainQuery = { txExists: async () => true, spenderOf: async () => undefined, txInputs: async () => undefined, tipMs: async () => emulator.now(), txMetadata: async () => undefined };
  const slot = { zeroTime: lucid.slotToUnixTime(0), zeroSlot: 0, slotLength: 1000 };
  const signer = createSigner({
    privateKey: w.agent.privateKey,
    policy: async () => policyFromAllowance({ datum: (await readAllowance(lucid, vault, g.unit)).datum, unit: g.unit, vault, network: "Custom", slot }),
    resolveInputs: async (refs) => (await lucid.utxosByOutRef(refs)).map((u) => ({ ref: `${u.txHash}#${u.outputIndex}`, address: u.address, datum: u.datum ?? null, assets: u.assets })),
    agentAddress: w.agent.address,
  });
  s = sessionFromParts({ lucid, vault, unit: g.unit, home: mkdtempSync(join(tmpdir(), "gendo-one-")), q, sign: (cbor) => signer.sign(cbor) });
}, 120_000);

describe("a one-click agent's release", () => {
  it("release_from_a_single_utxo", async () => {
    expect(await lucid.utxosAt(w.agent.address)).toHaveLength(1);
    const r = await walletPay(s, { to: w.stranger.address, amount_ada: 3, intent_id: "ONE-1", purpose: "one utxo" });
    expect(r, JSON.stringify(r)).toMatchObject({ status: "sent" });
    while (BigInt(emulator.now()) < BigInt(s.held.byIntent("ONE-1")!.settlesAt)) emulator.awaitBlock(1);
    const before = await lucid.utxosAt(w.agent.address);
    expect((await releaseMatured(s)).released).toEqual(["ONE-1"]);
    expect(await lucid.utxosAt(w.agent.address)).toEqual(before); // its one UTxO was only collateral: untouched
  });

  it("release_with_one_small_utxo: a single 2.6 ADA UTxO releases payment after payment without shrinking", async () => {
    for (const id of ["ONE-2", "ONE-3"]) {
      const r = await walletPay(s, { to: w.stranger.address, amount_ada: 3, intent_id: id, purpose: "small" });
      expect(r, JSON.stringify(r)).toMatchObject({ status: "sent" });
    }
    while (BigInt(emulator.now()) < BigInt(s.held.byIntent("ONE-3")!.settlesAt)) emulator.awaitBlock(1);
    lucid.selectWallet.fromPrivateKey(w.agent.privateKey);
    const have = (await lucid.utxosAt(w.agent.address)).reduce((n, u) => n + (u.assets.lovelace ?? 0n), 0n);
    await signAndSubmit(lucid, emulator, await lucid.newTx().pay.ToAddress(w.stranger.address, { lovelace: have - 2_600_000n - 200_000n }).complete(), [w.agent]);
    const before = await lucid.utxosAt(w.agent.address);
    expect(before).toHaveLength(1);
    expect((await releaseMatured(s)).released).toEqual(["ONE-2", "ONE-3"]);
    expect(await lucid.utxosAt(w.agent.address)).toEqual(before);
  });
});
