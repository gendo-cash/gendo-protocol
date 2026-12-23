// Held payments: an agent's payment to anyone off its allowance's list waits at the vault as a plain UTxO with a
// HeldDatum. Anyone may release it to its payee once the hold has passed; any one owner may cancel it before then.
import type { LucidEvolution, TxSignBuilder, UTxO } from "@lucid-evolution/lucid";
import { fromPlutusAddress } from "./address.js";
import type { ConfigUtxo } from "./chain.js";
import { MAX_RELEASE_FEE, heldFromData, spendRedeemer, type HeldDatum } from "./data.js";
import type { Vault } from "./vault.js";
import { resolveLogicRef, withLogic } from "./logic.js";

export type HeldUtxo = { utxo: UTxO; datum: HeldDatum };

export class HoldError extends Error {
  constructor(
    public readonly code: "NOT_YET" | "PAUSED" | "NOT_OWNER" | "NO_COLLATERAL",
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

/** The vault UTxOs shaped like held payments: no vault token and an inline HeldDatum. Shape only; see isGenuineHeld. */
export function heldOutputs(utxos: UTxO[], vault: Vault): HeldUtxo[] {
  return utxos.flatMap((utxo) => {
    if (utxo.address !== vault.address || !utxo.datum || Object.keys(utxo.assets).some((k) => k.startsWith(vault.hash))) return [];
    try {
      return [{ utxo, datum: heldFromData(utxo.datum) }];
    } catch {
      return [];
    }
  });
}

/**
 * Anyone can send a UTxO with a HeldDatum to the vault. A genuine held payment was created
 * by an AgentSpend of the allowance its datum names. `creatingTx` describes the tx that made
 * `held` (its hash, checked against the UTxO's, so a description of another tx can't vouch for
 * it): its inputs, each with the vault token it carried, and its vault redeemers ("spend:AgentSpend").
 * The caller builds it from chain data; nothing here fetches.
 */
export function isGenuineHeld(
  held: HeldUtxo,
  creatingTx: { hash: string; inputs: { address: string; unit?: string }[]; redeemers: string[] },
  vault: Vault,
): boolean {
  const unit = vault.hash + held.datum.allowance;
  return (
    creatingTx.hash === held.utxo.txHash &&
    creatingTx.redeemers.includes("spend:AgentSpend") &&
    creatingTx.inputs.some((i) => i.address === vault.address && i.unit === unit)
  );
}

/** How long a release or cancel stays submittable: `validityMs`, at most the vault's `max_tx_validity_ms` and 10 minutes. */
/** The least collateral a release posts. It is taken only if the script fails. */
export const RELEASE_COLLATERAL = 1_100_000n;

/**
 * Collateral for a release whose fee is `fee`: the ledger wants 150% of the fee (a release's fee is its
 * whole release fee, up to 1 ADA), so at most 1.5 ADA.
 */
export const releaseCollateralFor = (fee: bigint) => {
  const needed = (fee * 3n + 1n) / 2n;
  return needed > RELEASE_COLLATERAL ? needed : RELEASE_COLLATERAL;
};

/** The smallest key UTxO that can stand as any release's collateral: 1.5 ADA and a minimum-ADA return. */
export const RELEASE_COLLATERAL_UTXO = 2_500_000n;

const ttlOf = (config: ConfigUtxo, validityMs = 10 * 60_000) => Math.min(validityMs, Number(config.config.maxTxValidityMs));

/** The most held payments one release tx takes (onchain `max_releases`). */
export const MAX_RELEASES = 8;

/** Inputs in the ledger's order: by tx hash, then index. */
const ledgerOrder = (a: UTxO, b: UTxO) => (a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : a.outputIndex - b.outputIndex);

/**
 * Release a held payment: its UTxO is the only input, the payee gets the held value less the release fee
 * the hold carries, and that fee is the tx fee. The releaser only posts collateral (`collateral`, else the
 * selected wallet's largest pure-ADA UTxO), which is never spent, so anyone can release at no cost. The
 * lower bound is the chain tip (mempools reject a lower bound after it), which must already be past
 * `releaseAfter`. `tipMs` defaults to now - 60 s.
 */
export async function buildRelease(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  held: HeldUtxo,
  opts: ReleaseOpts = {},
): Promise<TxSignBuilder> {
  return buildReleases(lucid, vault, config, [held], opts);
}

type ReleaseOpts = { tipMs?: number; refScript?: UTxO; now?: number; validityMs?: number; collateral?: UTxO; logicRef?: UTxO | null };

/**
 * Release up to MAX_RELEASES held payments in one tx, sharing its fixed cost: each payee is paid by its own
 * output, in the inputs' ledger order (the contract pairs them by position), and the tx fee is the sum of their
 * release fees. Otherwise as `buildRelease`.
 */
export async function buildReleases(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  helds: HeldUtxo[],
  opts: ReleaseOpts = {},
): Promise<TxSignBuilder> {
  if (!helds.length || helds.length > MAX_RELEASES) throw new Error(`a release takes 1 to ${MAX_RELEASES} held payments`);
  const sorted = [...helds].sort((a, b) => ledgerOrder(a.utxo, b.utxo));
  const releaseAfter = sorted.reduce((m, h) => (h.datum.releaseAfter > m ? h.datum.releaseAfter : m), 0n);
  const releaseFee = sorted.reduce((n, h) => n + h.datum.releaseFee, 0n);
  if (config.config.paused) throw new HoldError("PAUSED", "the vault is paused; held payments wait until the owners resume it");
  const collateral =
    opts.collateral ??
    (await lucid.wallet().getUtxos())
      .filter((u) => Object.keys(u.assets).length === 1 && !u.scriptRef)
      .reduce<UTxO | undefined>((a, u) => (!a || (u.assets.lovelace ?? 0n) > (a.assets.lovelace ?? 0n) ? u : a), undefined);
  if (!collateral || (collateral.assets.lovelace ?? 0n) < RELEASE_COLLATERAL_UTXO)
    throw new HoldError("NO_COLLATERAL", `a release needs a key UTxO of at least ${RELEASE_COLLATERAL_UTXO} lovelace to post as collateral`);
  const tip = opts.tipMs ?? Date.now() - 60_000;
  const lowerMs = lucid.slotToUnixTime(lucid.unixTimeToSlot(Math.max(tip, Number(releaseAfter))));
  if (lowerMs > tip || BigInt(lowerMs) < releaseAfter)
    throw new HoldError("NOT_YET", `the hold ends at ${releaseAfter}; the chain tip is at ${tip}`);
  const logicRef = await resolveLogicRef(lucid, "pay", opts.logicRef);
  const build = () => {
    let b = lucid
      .newTx()
      .collectFrom(sorted.map((h) => h.utxo), spendRedeemer({ kind: "Release" }))
      .readFrom(opts.refScript ? [config.utxo, opts.refScript] : [config.utxo]);
    for (const h of sorted)
      b = b.pay.ToAddress(fromPlutusAddress(vault.network, h.datum.payee), { ...h.utxo.assets, lovelace: (h.utxo.assets.lovelace ?? 0n) - h.datum.releaseFee });
    b = b
      .validFrom(lowerMs)
      .validTo(Math.max(opts.now ?? Date.now(), tip) + ttlOf(config, opts.validityMs));
    return withLogic(opts.refScript ? b : b.attach.SpendingValidator(vault.script), vault, "pay", logicRef);
  };
  try {
    // No coin selection: the hold pays its own fee (all of its release fee); the collateral is only posted.
    // The fee pinned at the release fee: Lucid's evaluation draft would otherwise pay the surplus over
    // its estimate to a change output, and the release rule wants the fee to be the release fee.
    return await build().setMinFee(releaseFee).complete({
      coinSelection: false, presetWalletInputs: [collateral], includeLeftoverLovelaceAsFee: true, setCollateral: releaseCollateralFor(releaseFee),
    });
  } catch (e) {
    if (!/not have enough funds|Insufficient|minimum ADA/i.test(String((e as Error)?.message ?? e))) throw e;
    // The release costs more than the hold carries (sized for a release that references the script, or
    // fees went up): whoever releases makes up the difference from their wallet. The contract allows it
    // (the fee is then more than the release fee); an agent's own signer refuses it, so an agent never pays.
    return build().complete({ setCollateral: releaseCollateralFor(MAX_RELEASE_FEE * BigInt(sorted.length)) });
  }
}

/** Cancel a held payment: one owner's signature returns its exact value to the treasury. Works while paused. */
export async function buildCancel(
  lucid: LucidEvolution,
  vault: Vault,
  config: ConfigUtxo,
  held: HeldUtxo,
  owner: string,
  opts: { refScript?: UTxO; now?: number; validityMs?: number; logicRef?: UTxO | null } = {},
): Promise<TxSignBuilder> {
  if (!config.config.owners.includes(owner)) throw new HoldError("NOT_OWNER", "only a current owner can cancel a held payment");
  // The chain sets no time rule on Cancel, but a TTL keeps the tx's fate decidable.
  let b = lucid
    .newTx()
    .collectFrom([held.utxo], spendRedeemer({ kind: "Cancel" }))
    .readFrom(opts.refScript ? [config.utxo, opts.refScript] : [config.utxo])
    .pay.ToAddress(vault.address, held.utxo.assets)
    .addSignerKey(owner)
    .validTo((opts.now ?? Date.now()) + ttlOf(config, opts.validityMs));
  if (!opts.refScript) b = b.attach.SpendingValidator(vault.script);
  return withLogic(b, vault, "owner", await resolveLogicRef(lucid, "owner", opts.logicRef)).complete();
}
