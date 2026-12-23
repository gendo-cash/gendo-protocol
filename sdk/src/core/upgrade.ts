// Switching a vault's logics (the guard, onchain/lib/vault/guard.ak). The owners propose new logics at their
// threshold; the switch waits out the network's upgrade delay, during which any one owner may cancel it; once due,
// anyone activates it. Nothing moves and the vault keeps its address. The agent can do none of this.
import type { LucidEvolution, TxSignBuilder } from "@lucid-evolution/lucid";
import type { ConfigUtxo } from "./chain.js";
import { configToData, spendRedeemer, type ConfigDatum, type Hex } from "./data.js";
import { assertTestnetOutputs, bodyOf } from "./guards.js";
import { resolveLogicRef, withLogic } from "./logic.js";
import type { LogicOpts } from "./owner.js";
import { ownerTxTtl } from "./owner.js";
import { upgradeDelayMs, type Vault } from "./vault.js";

/** Slot rounding: bounds are kept this far inside what the guard checks. */
const SLOT_MARGIN_MS = 2_000;

type Builder = ReturnType<LucidEvolution["newTx"]>;

/** The config spent under `redeemer` by the guard, and written back as `next` with the same value. */
async function rewrite(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, next: ConfigDatum, kind: "OwnerOverride" | "CancelUpgrade" | "ActivateUpgrade", o: LogicOpts): Promise<Builder> {
  const b = lucid
    .newTx()
    .collectFrom([config.utxo], spendRedeemer({ kind }))
    .attach.SpendingValidator(vault.script)
    .pay.ToContract(vault.address, { kind: "inline", value: configToData(next) }, config.utxo.assets);
  return withLogic(b, vault, "guard", await resolveLogicRef(lucid, "guard", o.logicRef));
}

async function done(b: Builder): Promise<TxSignBuilder> {
  const tx = await b.complete();
  assertTestnetOutputs(bodyOf(tx));
  return tx;
}

const now = (lucid: LucidEvolution) => lucid.slotToUnixTime(lucid.currentSlot());

/**
 * Propose switching to `logics`, signed by the owners at their threshold (`signerKeys`): it takes effect only
 * once anyone activates it, from the time returned, at least the network's upgrade delay after this tx.
 */
export async function proposeLogics(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, logics: Hex[], signerKeys: string[], o: LogicOpts = {}): Promise<{ tx: TxSignBuilder; after: number }> {
  if (!logics.length) throw new Error("propose at least one logic");
  const upper = now(lucid) + ownerTxTtl();
  const after = upper + Number(upgradeDelayMs(vault.network)) + SLOT_MARGIN_MS;
  let b = await rewrite(lucid, vault, config, { ...config.config, pending: { logics, after: BigInt(after) } }, "OwnerOverride", o);
  for (const k of new Set(signerKeys)) b = b.addSignerKey(k);
  return { tx: await done(b.validTo(upper)), after };
}

/** Any one owner (`signerKey`) drops the proposed switch, while it isn't due yet. */
export async function cancelLogics(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, signerKey: string, o: LogicOpts = {}): Promise<TxSignBuilder> {
  const pending = config.config.pending;
  if (!pending) throw new Error("no switch of logics is waiting");
  const upper = Math.min(now(lucid) + ownerTxTtl(), Number(pending.after) - SLOT_MARGIN_MS);
  if (upper <= now(lucid)) throw new Error("the switch is due: it can no longer be cancelled");
  const { pending: _, ...rest } = config.config;
  return done((await rewrite(lucid, vault, config, rest, "CancelUpgrade", o)).addSignerKey(signerKey).validTo(upper));
}

/** Anyone puts a due switch into effect (the selected wallet pays the fee). */
export async function activateLogics(lucid: LucidEvolution, vault: Vault, config: ConfigUtxo, o: LogicOpts = {}): Promise<TxSignBuilder> {
  const pending = config.config.pending;
  if (!pending) throw new Error("no switch of logics is waiting");
  const lower = Number(pending.after) + SLOT_MARGIN_MS;
  if (now(lucid) < lower) throw new Error(`the switch isn't due until ${new Date(lower).toISOString()}`);
  const { pending: _, ...rest } = config.config;
  return done((await rewrite(lucid, vault, config, { ...rest, logics: pending.logics }, "ActivateUpgrade", o)).validFrom(lower).validTo(now(lucid) + ownerTxTtl()));
}
