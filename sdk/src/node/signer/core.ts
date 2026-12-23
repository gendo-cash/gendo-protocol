// The signer's decision, shared by the socket daemon and the in-process signer in gendo-agent:
// the same intent dedupe, the same policy, state persisted before the witness leaves.
import { appendFileSync } from "node:fs";
import { CML, credentialToAddress, type Network } from "@lucid-evolution/lucid";
import { fromPlutusAddress } from "../../core/address.js";
import { fmt } from "../../core/assets.js";
import { describeTx } from "../../core/cosign.js";
import type { AllowanceDatum } from "../../core/data.js";
import { txFate, type ChainQuery, type Fate } from "../../core/idempotency.js";
import { unitOf } from "../../core/limits.js";
import { appFor } from "../../core/apps/catalogue.js";
import { appModule } from "../../core/apps/registry.js";
import type { Vault } from "../../core/vault.js";
import { checkIntent, factsOf } from "./dedupe.js";
import { evaluate, evaluateAbsorb, evaluateRelease, isAbsorbTx, isReleaseTx, type ResolvedInput, type SignerPolicy } from "./policy.js";
import { fileStateStore, type SignerStateStore } from "./state.js";

export type SignerCoreOptions = {
  privateKey: string;
  /** Fixed (the daemon's config file) or read fresh for every tx (gendo-agent: the allowance as it is now). */
  policy: SignerPolicy | (() => Promise<SignerPolicy>);
  /** JSON file for counters + intent table. Without it, state is in memory only (tests). */
  statePath?: string;
  /** Where the state lives instead of `statePath` (the server keeps a hosted agent's in its database). */
  stateStore?: SignerStateStore;
  auditLog?: string;
  chain?: ChainQuery;
  now?: () => number;
  /**
   * Reads a tx's inputs from the chain. With it the signer also signs the agent's own releases (see
   * evaluateRelease); without it (the socket daemon) it refuses every release.
   */
  resolveInputs?: (refs: { txHash: string; outputIndex: number }[]) => Promise<ResolvedInput[]>;
  /** The agent's key address, where its collateral sits (default: the enterprise address of the policy's agent key). */
  agentAddress?: string;
};

export function witnessFor(txCbor: string, privateKey: string): string {
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const hash = CML.hash_transaction(tx.body());
  const sk = CML.PrivateKey.from_bech32(privateKey);
  const ws = CML.TransactionWitnessSetBuilder.new();
  ws.add_vkey(CML.make_vkey_witness(hash, sk));
  return ws.build().to_cbor_hex();
}

/** Signs only what the policy allows; a refusal throws `signer refused: <reason>`, as the socket client does. */
export function createSigner(opts: SignerCoreOptions): { sign(txCbor: string): Promise<string> } {
  const policyNow = async () => (typeof opts.policy === "function" ? opts.policy() : opts.policy);
  const vaultOf = (policy: SignerPolicy) => {
    const hash = CML.Address.from_bech32(policy.vaultAddress).payment_cred()?.as_script()?.to_hex();
    if (!hash) throw new Error("policy.vaultAddress is not a script address");
    return { hash };
  };
  if (typeof opts.policy !== "function") vaultOf(opts.policy); // a bad fixed policy fails at start
  const store = opts.stateStore ?? fileStateStore(opts.statePath);
  const state = store.load();
  const now = opts.now ?? Date.now;
  const audit = (entry: object) => {
    if (opts.auditLog) appendFileSync(opts.auditLog, JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + "\n");
  };
  const refuse = (txHash: string, reason: string): never => {
    audit({ txHash, decision: "refused", reason });
    throw new Error(`signer refused: ${reason}`);
  };

  /**
   * A release of one of the agent's own held payments (the hold pays its fee) or an absorb of its own budget's
   * pots (its own ADA pays the fee): no intent, no budget, each checked input by input against the chain.
   */
  async function decideOwn(txCbor: string, policy: SignerPolicy, evaluateOwn: typeof evaluateRelease, word: string): Promise<string> {
    const body = CML.Transaction.from_cbor_hex(txCbor).body();
    const hash = CML.hash_transaction(body).to_hex();
    if (!opts.resolveInputs) return refuse(hash, `this signer doesn't sign ${word}s`);
    const list = (l: CML.TransactionInputList | undefined) =>
      l ? [...Array(l.len()).keys()].map((i) => ({ txHash: l.get(i).transaction_id().to_hex(), outputIndex: Number(l.get(i).index()) })) : [];
    const testnet = policy.vaultAddress.startsWith("addr_test");
    const network: Network = testnet ? "Preprod" : "Mainnet";
    const agentAddress = opts.agentAddress ?? credentialToAddress(network, { type: "Key", hash: policy.agentKeyHash });
    const inputs = await opts.resolveInputs([...list(body.inputs()), ...list(body.collateral_inputs()), ...list(body.reference_inputs())]);
    const decision = evaluateOwn({ agentKeyHash: policy.agentKeyHash, vaultAddress: policy.vaultAddress, allowanceUnit: policy.allowanceUnit, agentAddress, network, slot: policy.slot }, txCbor, inputs);
    if (!decision.ok) return refuse(hash, decision.reason);
    // An absorb's fee comes from the agent's own ADA: it counts toward the hourly rate. A release pays for itself.
    if (word === "absorb") {
      const t = now();
      const recent = state.signed.filter((s) => s.at > t - 3_600_000).length;
      if (recent >= policy.maxTxPerHour) return refuse(hash, `rate limit: ${recent} txs in the last hour`);
      state.signed.push({ at: t, assets: {} });
      store.save(state, t); // persisted BEFORE the witness leaves
    }
    audit({ txHash: hash, decision: `signed ${word}`, out: fmt(decision.out) });
    return witnessFor(txCbor, opts.privateKey);
  }

  async function decide(txCbor: string): Promise<string> {
    const t = now();
    const policy = await policyNow();
    const vault = vaultOf(policy);
    try {
      if (isReleaseTx(txCbor)) return decideOwn(txCbor, policy, evaluateRelease, "release");
      if (isAbsorbTx(txCbor)) return decideOwn(txCbor, policy, evaluateAbsorb, "absorb");
    } catch (e) {
      if ((e as Error).message.startsWith("signer refused:")) throw e;
      return refuse("", `unreadable tx: ${(e as Error).message}`);
    }
    let facts: ReturnType<typeof factsOf>;
    let intentId: string;
    try {
      facts = factsOf(txCbor, policy.slot);
      // Attribute the single input to the vault so describeTx reads the vault's own redeemer.
      // `evaluate` below refuses any tx where that input isn't the configured allowance.
      const inputAddresses = facts.inputs.length === 1 ? { [`${facts.inputs[0]!.txHash}#${facts.inputs[0]!.index}`]: policy.vaultAddress } : {};
      const intent = describeTx(txCbor, { vault, inputAddresses }).intent; // verified against the redeemer hash
      if (!intent?.id) return refuse(facts.hash, "tx carries no verifiable intent record");
      intentId = intent.id;
    } catch (e) {
      if ((e as Error).message.startsWith("signer refused:")) throw e;
      return refuse("", `unreadable tx or intent: ${(e as Error).message}`);
    }

    const prev = state.intents[intentId];
    let fate: Fate | undefined;
    if (prev && prev.hash !== facts.hash) fate = opts.chain ? await txFate(opts.chain, prev, t) : undefined;
    const dedupe = checkIntent(prev, facts.hash, fate);
    if (!dedupe.ok) return refuse(facts.hash, dedupe.reason);

    const reSign = prev?.hash === facts.hash; // same body: don't count it twice
    const decision = evaluate(policy, reSign ? { ...state, signed: [] } : state, txCbor, t);
    if (!decision.ok) return refuse(facts.hash, decision.reason);

    if (!reSign) {
      if (!decision.coSigned) state.signed.push({ at: t, assets: decision.out, ...(decision.input ? { input: decision.input } : {}) }); // escalations don't count against the agent's budget
      state.intents[intentId] = { ...facts, at: t };
    }
    store.save(state, t); // persisted BEFORE the witness leaves
    audit({ txHash: facts.hash, intentId, decision: reSign ? "re-signed" : "signed", out: fmt(decision.out) });
    return witnessFor(txCbor, opts.privateKey);
  }

  // One at a time: the dedupe check and the state write must not interleave with another request for the same intent.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    sign(txCbor) {
      const run = queue.then(() => decide(txCbor));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

/** The in-process signer's second opinion, read off the allowance itself: nothing to configure. */
export function policyFromAllowance(a: { datum: AllowanceDatum; unit: string; vault: Vault; network: Network; slot: SignerPolicy["slot"] }): SignerPolicy {
  return {
    agentKeyHash: a.datum.agent,
    vaultAddress: a.vault.address,
    allowanceUnit: a.unit,
    destinations: a.datum.destinations.map((d) => fromPlutusAddress(a.network, d)),
    maxTxPerHour: 30,
    maxPerDay: Object.fromEntries(a.datum.caps.map((c) => [unitOf(c.policy, c.name), c.windowCap])),
    maxTtlMs: 15 * 60_000,
    maxCoSignedTtlMs: 2 * 3_600_000,
    allowCoSigned: true,
    allowHeld: true,
    slot: a.slot,
    // The apps this allowance grants that the catalogue deploys on this network.
    apps: a.datum.apps.flatMap((name) => {
      const mod = appModule(name);
      const found = mod ? appFor(name, a.network) : undefined;
      return mod && found ? [{ adapterReward: mod.adapter(a.network).rewardAddress, orderAddress: mod.orderAddress(a.network) }] : [];
    }),
  };
}
