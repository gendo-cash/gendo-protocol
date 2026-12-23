// The shared logic, split by path: three stake validators per network (payments, trades, owners) that run
// every vault's rules, plus the frozen guard (the owners' override and switching logics). A vault's forwarder
// passes only when the tx withdraws zero from one of the logics its config names, or from the guard, with a
// redeemer naming that vault; each refuses paths that aren't its own.
import { Constr, Data, validatorToRewardAddress, type LucidEvolution, type Network, type Script, type TxSignBuilder, type UTxO } from "@lucid-evolution/lucid";
import { assertTestNetwork, guardHash, guardScript, logicHashOf, logicScript, refHolderAddress, type LogicGroup, type OutRef, type Vault } from "./vault.js";
import type { Hex } from "./data.js";

export type { LogicGroup };
export const LOGIC_GROUPS: LogicGroup[] = ["pay", "trade", "owner"];
/** A shared script: one of the logics, or the guard. */
export type Judge = LogicGroup | "guard";

/** The logics a new vault's config names: all three of this code. */
export const currentLogics = (): Hex[] => LOGIC_GROUPS.map(logicHashOf);

const scriptOf = (network: Network, j: Judge): Script => (j === "guard" ? guardScript(network) : logicScript(j));
export const judgeHash = (network: Network, j: Judge): Hex => (j === "guard" ? guardHash(network) : logicHashOf(j));

/** Where a shared script's zero withdrawal is taken from: its script reward account. */
export const logicRewardAddress = (network: Network, j: Judge): string => validatorToRewardAddress(network, scriptOf(network, j));
/** Every shared script's reward account on `network`. */
export const judgeRewardAddresses = (network: Network): string[] => (["pay", "trade", "owner", "guard"] as Judge[]).map((j) => logicRewardAddress(network, j));

/** `LogicRedeemer { vault }`, the withdraw redeemer of every shared script: which vault's rules it runs. */
export const logicRedeemer = (vaultHash: string): string => Data.to(new Constr(0, [vaultHash]));

/**
 * Each shared script's published reference copy per network, parked at the always-fail holder by
 * sdk/scripts/deploy-logic.ts. Absent: not deployed yet, and txs carry it inline.
 */
export const LOGIC_REFS: Partial<Record<Network, Partial<Record<Judge, OutRef>>>> = {
  Preprod: {
    pay: { txHash: "8026d781d88b512516493cdefc816063b734bbbb496e00dbcacb443322df204e", outputIndex: 0 },
    trade: { txHash: "b0d64f301deab1e53da8a6258bb5bd87ad58774a796e0f1bc4a7e1bf1712cdb1", outputIndex: 0 },
    owner: { txHash: "3931e41f51f63303f8310723ea9c47757d66a1f58dad738be87c4d6f9448d40f", outputIndex: 0 },
    guard: { txHash: "84aeda97f9f11a112bdb51abdc7346a5be09be2eff83ecc49b159bb53271f78a", outputIndex: 0 },
  },
};

/**
 * A shared script's reference copy on `network`: the pinned one where LOGIC_REFS lists it; on a local
 * network (devnet, emulator) any copy at the always-fail holder. A copy of other code is ignored.
 */
export async function findLogicRef(lucid: LucidEvolution, network: Network, j: Judge): Promise<UTxO | undefined> {
  const want = scriptOf(network, j).script;
  const pinned = LOGIC_REFS[network]?.[j];
  const candidates = pinned ? await lucid.utxosByOutRef([pinned]) : network === "Custom" ? await lucid.utxosAt(refHolderAddress(network)) : [];
  return candidates.find((u) => u.scriptRef?.script === want);
}

/** A builder's `logicRef` option: a UTxO is used as given, `null` carries the script inline, absent looks it up. */
export async function resolveLogicRef(lucid: LucidEvolution, j: Judge, given?: UTxO | null): Promise<UTxO | undefined> {
  if (given === null) return undefined;
  return given ?? findLogicRef(lucid, lucid.config().network!, j);
}

/** Reference-script bytes a shared script adds to a tx's fee when it rides by reference. */
export const logicRefBytes = (network: Network, j: Judge, ref?: UTxO) => (ref ? scriptOf(network, j).script.length / 2 : 0);

type Builder = ReturnType<LucidEvolution["newTx"]>;

/** Run shared script `j` for `vault` in this tx: its zero withdrawal, and its script by reference or inline. */
export function withLogic(b: Builder, vault: Vault, j: Judge, ref?: UTxO): Builder {
  const withdrawn = b.withdraw(logicRewardAddress(vault.network, j), 0n, logicRedeemer(vault.hash));
  return ref ? withdrawn.readFrom([ref]) : withdrawn.attach.WithdrawalValidator(scriptOf(vault.network, j));
}

/** What sits in shared script `j`'s reward account. Above zero, every vault's zero withdrawal from it fails until it's swept. */
export async function logicRewardBalance(lucid: LucidEvolution, j: Judge): Promise<bigint> {
  return (await lucid.rewardAccountAt(logicRewardAddress(lucid.config().network!, j))).rewards;
}

/**
 * Sweep shared script `j`'s reward account, undefined when it's empty. A withdrawal must take the whole
 * balance, so anything that lands there (a retired pool's deposit, a proposal's refund) makes every
 * vault's zero withdrawal fail until someone takes it out. Anyone may: the tx names no real vault
 * and spends nothing of one, so the script passes. The selected wallet pays the fee and keeps the balance.
 */
export async function buildLogicSweep(lucid: LucidEvolution, j: Judge, opts: { logicRef?: UTxO | null } = {}): Promise<TxSignBuilder | undefined> {
  const network = lucid.config().network!;
  assertTestNetwork(network);
  const balance = await logicRewardBalance(lucid, j);
  if (balance === 0n) return undefined;
  const ref = await resolveLogicRef(lucid, j, opts.logicRef);
  const b = lucid.newTx().withdraw(logicRewardAddress(network, j), balance, logicRedeemer(judgeHash(network, j)));
  return (ref ? b.readFrom([ref]) : b.attach.WithdrawalValidator(scriptOf(network, j))).complete();
}
