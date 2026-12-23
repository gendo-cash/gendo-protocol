// Our orders under SundaeSwap's own order validator (V3, the compiled script Sundae deployed
// on preprod), evaluated locally: an order we place must be decodable by Sundae, or its funds
// are stuck. Here our orders are cancelled back to the vault through Sundae's own Cancel
// path, which is satisfied by the adapter's withdrawal (`Script(adapter)` in the owner):
// by the order's agent before its deadline, by anyone after it.
import { beforeAll, describe, expect, it } from "vitest";
import { Constr, Data, applyDoubleCborEncoding, validatorToScriptHash, type Emulator, type LucidEvolution, type Script, type UTxO } from "@lucid-evolution/lucid";
import scripts from "../fixtures/sundae-v3-scripts.json" with { type: "json" };
import { SUNDAE_DEVNET_IDENT } from "../../src/core/apps/catalogue.js";
import { sundaeAdapter } from "../../src/core/apps/sundae/adapter.js";
import { CANCEL, ORDER_CANCEL, orderDatumFromData, orderDatumToData, type SundaeOrder, type SundaeSettings } from "../../src/core/apps/sundae/data.js";
import { buildCancel, expiredOrders } from "../../src/core/apps/sundae/cancel.js";
import { buildAgentTrade } from "../../src/core/apps/sundae/trade.js";
import { treasuryUtxos } from "../../src/core/chain.js";
import { toPlutusAddress } from "../../src/core/address.js";
import type { Vault } from "../../src/core/vault.js";
import { ADA, signAndSubmit } from "../helpers.js";
import { HOUR, SDEV, sundaeWorld } from "../sundae-world.js";

let w: Awaited<ReturnType<typeof sundaeWorld>>;
let lucid: LucidEvolution;
let emulator: Emulator;
let vault: Vault;
const orderScript: Script = { type: "PlutusV2", script: applyDoubleCborEncoding(scripts.preprod.orderSpend.compiledCode) };
const TTL = 600_000n;
const settings: SundaeSettings = { pools: [SUNDAE_DEVNET_IDENT], maxSlippageBps: 300n, maxProtocolFee: 1_000_000n, maxOrderTtlMs: TTL };
const treasury = async () => (await treasuryUtxos(lucid, vault)).reduce((n, u) => n + u.assets.lovelace!, 0n);

/** Place `n` orders of ours (one trade) and return their UTxOs. */
async function place(intentId: string, n = 1): Promise<UTxO[]> {
  const ctx = await w.agentCtx();
  const leg = { pool: SUNDAE_DEVNET_IDENT, amountIn: 2n * ADA, aToB: true };
  const built = await buildAgentTrade({ ...ctx, ...leg, legs: Array(n).fill(leg), intentId, purpose: "compat" });
  await signAndSubmit(lucid, emulator, built.tx, [w.agent]);
  return (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.txHash === built.tx.toHash());
}

beforeAll(async () => {
  w = await sundaeWorld({ ...settings, maxOrderTtlMs: TTL });
  ({ lucid, emulator, vault } = w);
});

describe("our orders under SundaeSwap's own order validator (emulator)", () => {
  it("the catalogue's order script is the one SundaeSwap deployed", () => {
    expect(validatorToScriptHash(orderScript)).toBe(scripts.preprod.orderSpend.hash);
    expect(SDEV.deployment.orderScript).toBe(scripts.preprod.orderSpend.hash);
  });

  it("its own agent cancels two orders before their deadline: Sundae accepts, the vault's treasury gets both back in full", async () => {
    const orders = await place("c-agent", 2);
    expect(orders.length).toBe(2);
    const before = await treasury();
    lucid.selectWallet.fromAddress(w.agent.address, await lucid.utxosAt(w.agent.address));
    const tx = await buildCancel(lucid, { orders, orderScript: { script: orderScript }, adapterRef: w.adapterRef, agent: w.agent.pkh, now: emulator.now() });
    await signAndSubmit(lucid, emulator, tx, [w.agent]);
    expect(await treasury()).toBe(before + orders.reduce((n, o) => n + o.assets.lovelace!, 0n));
  });

  it("a stranger can't cancel before the deadline: preflight says why, and the adapter refuses it anyway", async () => {
    const [order] = await place("c-early");
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    await expect(buildCancel(lucid, { orders: [order!], orderScript: { script: orderScript }, adapterRef: w.adapterRef, now: emulator.now() })).rejects.toThrow(/before its deadline/);
    await expect(buildCancel(lucid, { orders: [order!], orderScript: { script: orderScript }, adapterRef: w.adapterRef, now: emulator.now(), skipPreflight: true })).rejects.toThrow(/failed script execution Withdraw\[0\]/);
  });

  it("Sundae's validator really runs: without the adapter's withdrawal the order's owner isn't satisfied", async () => {
    const [order] = (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.datum);
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const tx = lucid.newTx().collectFrom([order!], ORDER_CANCEL).attach.SpendingValidator(orderScript).pay.ToAddress(vault.address, order!.assets).complete();
    await expect(tx).rejects.toThrow(/failed script execution Spend\[/);
  });

  it("after the deadline anyone cancels it back to the vault; a refund one lovelace short is refused", async () => {
    const [order] = (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.datum);
    emulator.awaitSlot(Number((TTL + HOUR) / 1000n));
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const short = lucid
      .newTx()
      .collectFrom([order!], ORDER_CANCEL)
      .attach.SpendingValidator(orderScript)
      .withdraw(sundaeAdapter("Custom").rewardAddress, 0n, CANCEL)
      .readFrom([w.adapterRef!])
      .pay.ToAddress(vault.address, { ...order!.assets, lovelace: order!.assets.lovelace! - 1n })
      .validFrom(emulator.now() - 1_000)
      .complete();
    await expect(short).rejects.toThrow(/failed script execution Withdraw\[0\]/);
    const before = await treasury();
    const tx = await buildCancel(lucid, { orders: [order!], orderScript: { script: orderScript }, adapterRef: w.adapterRef, now: emulator.now() });
    await signAndSubmit(lucid, emulator, tx, [w.d]);
    expect(await treasury()).toBe(before + order!.assets.lovelace!);
  });

  it("a cancel's validity starts a minute back (a node's tip lags the wall clock), or just past the deadline when that's later", async () => {
    const lower = (tx: { toTransaction(): { body(): { validity_interval_start(): bigint | undefined } } }) => lucid.slotToUnixTime(Number(tx.toTransaction().body().validity_interval_start()!));
    const [order] = await place("c-lower");
    lucid.selectWallet.fromAddress(w.agent.address, await lucid.utxosAt(w.agent.address));
    const now = emulator.now();
    const early = await buildCancel(lucid, { orders: [order!], orderScript: { script: orderScript }, adapterRef: w.adapterRef, agent: w.agent.pkh, now });
    expect(lower(early)).toBeLessThanOrEqual(now - 60_000);
    // Just past the deadline: a minute back would still be before it, so the bound is the first slot after it.
    const deadline = Number(orderDatumFromData(order!.datum!)!.deadline);
    emulator.awaitSlot(Math.ceil((deadline - emulator.now()) / 1000) + 2);
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const tx = await buildCancel(lucid, { orders: [order!], orderScript: { script: orderScript }, adapterRef: w.adapterRef, now: emulator.now() });
    expect(lower(tx)).toBeGreaterThan(deadline);
    expect(lower(tx)).toBeLessThanOrEqual(emulator.now());
    await signAndSubmit(lucid, emulator, tx, [w.d]);
  });

  it("finds this vault's expired orders, at most three a tx, and refunds them with the bundled order validator", async () => {
    for (const o of (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.datum)) expect(o.address).toBe(SDEV.orderAddress);
    const placed = await place("c-found", 3);
    const more = await place("c-found-2", 1);
    const stillOpen = await expiredOrders(lucid, vault.address, emulator.now());
    for (const u of [...placed, ...more]) expect(stillOpen.map((x) => x.txHash)).not.toContain(u.txHash);
    emulator.awaitSlot(Number(TTL / 1000n) + 700);
    const due = await expiredOrders(lucid, vault.address, emulator.now());
    expect(due.length).toBe(3);
    expect(await expiredOrders(lucid, "addr_test1wz5cn230um3cve5gvvgk9kxveqcd888r3vl3rtxn3qxpvhcv0tzpr", emulator.now())).toEqual([]);
    lucid.selectWallet.fromPrivateKey(w.d.privateKey);
    const before = await treasury();
    await signAndSubmit(lucid, emulator, await buildCancel(lucid, { orders: due, adapterRef: w.adapterRef, now: emulator.now() }), [w.d]);
    expect(await treasury()).toBe(before + due.reduce((n, o) => n + o.assets.lovelace!, 0n));
  });

  it("Sundae decodes the whole datum: a well-formed order cancels, the same order with a malformed Swap is refused", async () => {
    // Orders owned by c's key alone (AtLeast 1 [c]); only the datum's shape differs.
    const good: SundaeOrder = {
      poolIdent: SUNDAE_DEVNET_IDENT, owner: { adapter: "00".repeat(28), owners: [w.c.pkh], threshold: 1n }, maxProtocolFee: 1n, destination: toPlutusAddress(w.c.address),
      offer: { policy: "", name: "", amount: 1n }, minReceived: { policy: SDEV.deployment.poolPolicy, name: "54455354", amount: 1n }, deadline: 0n, agent: w.c.pkh,
    };
    const bad = Data.from(orderDatumToData(good)) as Constr<Data>;
    bad.fields[4] = new Constr(1, [["", 1n], ["", "", 1n]]); // a 2-element offer: not a SingletonValue
    lucid.selectWallet.fromPrivateKey(w.c.privateKey);
    const put = await lucid
      .newTx()
      .pay.ToContract(SDEV.orderAddress, { kind: "inline", value: orderDatumToData(good) }, { lovelace: 3n * ADA })
      .pay.ToContract(SDEV.orderAddress, { kind: "inline", value: Data.to(bad) }, { lovelace: 3n * ADA })
      .complete();
    await signAndSubmit(lucid, emulator, put, [w.c]);
    const [okOrder, badOrder] = (await lucid.utxosAt(SDEV.orderAddress)).filter((u) => u.txHash === put.toHash()).sort((a, b) => a.outputIndex - b.outputIndex);
    const cancel = (o: UTxO) => lucid.newTx().collectFrom([o], ORDER_CANCEL).attach.SpendingValidator(orderScript).addSigner(w.c.address).pay.ToAddress(w.c.address, { lovelace: 2n * ADA }).complete();
    await expect(cancel(badOrder!)).rejects.toThrow(/failed script execution/);
    await signAndSubmit(lucid, emulator, await cancel(okOrder!), [w.c]);
  });
});
