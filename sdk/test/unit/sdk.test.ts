import { describe, expect, it } from "vitest";
import { CML, Constr, Data, generatePrivateKey } from "@lucid-evolution/lucid";
import {
  addressFromData,
  addressToData,
  allowanceFromData,
  allowanceToData,
  configFromData,
  configToData,
  type AllowanceDatum,
} from "../../src/core/data.js";
import { canonicalJson, intentHash, intentMetadata, verifyIntent, type Intent } from "../../src/core/intent.js";
import { configChangeProblems, floorDiv, nextAllowance, wellFormedProblems, LimitError } from "../../src/core/limits.js";
import { evaluate, type SignerPolicy } from "../../src/node/signer/policy.js";
import { logicRedeemer, logicRewardAddress } from "../../src/core/logic.js";

const k = (n: number) => n.toString(16).padStart(2, "0").repeat(28);

const base: AllowanceDatum = {
  agent: k(1),
  destinations: [{ payment: { type: "Key", hash: k(2) }, stake: { type: "Key", hash: k(3) } }],
  caps: [{ policy: "", name: "", windowCap: 50n, txCap: 20n }],
  spent: [0n],
  windowStart: 1000n,
  periodMs: 100n,
  expiresAt: 100_000n,
  maxFee: 5n,
  apps: [], reinvest: false,
};

describe("data encoding", () => {
  it("allowance datum round-trips", () => {
    expect(allowanceFromData(allowanceToData(base))).toEqual(base);
  });
  it("config round-trips and Bool uses Aiken's constructor order", () => {
    const c = { logics: [k(7)], owners: [k(1), k(2)], threshold: 2n, paused: true, maxTxValidityMs: 10n, apps: [], holdMs: 0n };
    expect(configFromData(configToData(c))).toEqual(c);
    expect(Data.to(addressToData({ payment: { type: "Key", hash: k(9) }, stake: null }))).toContain("d87a80"); // None = Constr 1 []
  });
  it("address with pointer round-trips", () => {
    const a = { payment: { type: "Key" as const, hash: k(4) }, stake: { pointer: [1n, 2n, 3n] as [bigint, bigint, bigint] } };
    expect(addressFromData(addressToData(a))).toEqual(a);
  });
  it("rejects garbage as an allowance datum", () => {
    expect(() => allowanceFromData(Data.to(42n))).toThrow();
  });
});

describe("limits mirror", () => {
  it("floorDiv matches Plutus divideInteger", () => {
    expect(floorDiv(-1n, 100n)).toBe(-1n);
    expect(floorDiv(199n, 100n)).toBe(1n);
  });
  it("deny-by-default problems", () => {
    // An empty payee list is valid: every payment then goes through a hold.
    expect(wellFormedProblems({ ...base, destinations: [] })).toEqual([]);
    expect(wellFormedProblems({ ...base, spent: [-1n] })).toContain("negative spent");
    expect(wellFormedProblems({ ...base, periodMs: 0n })).toContain("period must be > 0");
    const capOut = "cap outside 0 < tx cap <= window cap";
    expect(wellFormedProblems({ ...base, caps: [{ policy: "", name: "", windowCap: 50n, txCap: 0n }] })).toContain(capOut);
    expect(wellFormedProblems({ ...base, caps: [{ policy: "", name: "", windowCap: 50n, txCap: 51n }] })).toContain(capOut);
    expect(wellFormedProblems({ ...base, caps: [{ policy: "", name: "", windowCap: 50n, txCap: 50n }] })).toEqual([]);
  });
  const cfg = { owners: [k(7)], threshold: 1n, paused: false, maxTxValidityMs: 50n, apps: [], holdMs: 0n };
  const args = { datum: base, config: cfg, fee: 1n, lower: 1010n, upper: 1020n, payTo: base.destinations };
  it("computes the next datum, rolling the window", () => {
    expect(nextAllowance({ ...args, delta: { lovelace: 10n } }).spent).toEqual([10n]);
    const rolled = nextAllowance({ ...args, datum: { ...base, spent: [50n] }, lower: 1210n, upper: 1220n, delta: { lovelace: 10n } });
    expect(rolled.windowStart).toBe(1200n);
    expect(rolled.spent).toEqual([10n]);
  });
  it("refuses straddling, caps and destinations with typed codes", () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as LimitError).code;
      }
    };
    expect(code(() => nextAllowance({ ...args, lower: 1090n, upper: 1110n, delta: { lovelace: 1n } }))).toBe("TIME");
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 21n } }))).toBe("TX_CAP");
    expect(code(() => nextAllowance({ ...args, datum: { ...base, spent: [45n] }, delta: { lovelace: 10n } }))).toBe("WINDOW_CAP");
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 1n, abc: 1n } }))).toBe("UNCAPPED_ASSET");
    expect(
      code(() => nextAllowance({ ...args, delta: { lovelace: 1n }, payTo: [{ payment: { type: "Key", hash: k(2) }, stake: null }] })),
    ).toBe("DESTINATION");
    expect(code(() => nextAllowance({ ...args, config: { ...cfg, paused: true }, delta: { lovelace: 1n } }))).toBe("PAUSED");
  });
});

describe("intent records", () => {
  const intent: Intent = {
    v: 1,
    id: "INV-1",
    kind: "agent_spend",
    allowance: "aa",
    agent: k(1),
    payments: [{ to: "addr_test1...", assets: { lovelace: "5000000" } }],
    purpose: "pay invoice — ünïcödé ".repeat(10),
    created_at: "2026-10-05T00:00:00.000Z",
  };
  it("canonical JSON is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
  });
  it("metadata chunks are <= 64 bytes and verify against the redeemer hash", () => {
    const m = intentMetadata(intent);
    for (const c of m.j) expect(new TextEncoder().encode(c).length).toBeLessThanOrEqual(64);
    expect(verifyIntent(m, intentHash(intent))).toEqual(JSON.parse(canonicalJson(intent)));
    expect(() => verifyIntent(m, "00".repeat(32))).toThrow();
  });
  it("a payment's ref is part of the hash, and a payment without one hashes as it always did", () => {
    const withRef: Intent = { ...intent, payments: [{ ...intent.payments[0]!, ref: "INV-1043" }] };
    expect(intentHash(withRef)).not.toBe(intentHash(intent));
    expect(verifyIntent(intentMetadata(withRef), intentHash(withRef)).payments[0]!.ref).toBe("INV-1043");
    const absent: Intent = { ...intent, payments: [{ ...intent.payments[0]!, ref: undefined }] };
    expect(canonicalJson(absent)).toBe(canonicalJson(intent));
  });
});

describe("signer policy", () => {
  // Minimal tx: 1 input, outputs to the vault (carrying the allowance token) + a destination, ttl, required signer.
  const sk = CML.PrivateKey.from_bech32(generatePrivateKey());
  const agentPkh = sk.to_public().hash().to_hex();
  const vaultAddr = CML.EnterpriseAddress.new(0, CML.Credential.new_script(CML.ScriptHash.from_hex(k(5)))).to_address().to_bech32();
  const dest = CML.EnterpriseAddress.new(0, CML.Credential.new_pub_key(CML.Ed25519KeyHash.from_hex(k(6)))).to_address().to_bech32();
  const other = CML.EnterpriseAddress.new(0, CML.Credential.new_pub_key(CML.Ed25519KeyHash.from_hex(k(8)))).to_address().to_bech32();
  // 28-byte names: the length CBOR-encodes as two bytes, which a naive `to_cbor_hex().slice(2)` keeps.
  const allowanceUnit = k(5) + "a1".repeat(28);
  const otherAllowance = k(5) + "a2".repeat(28);
  const token = k(7) + "746f6b";
  const value = (lovelace: bigint, units: Record<string, bigint>) => {
    const ma = CML.MultiAsset.new();
    for (const [u, q] of Object.entries(units))
      ma.set(CML.ScriptHash.from_hex(u.slice(0, 56)), CML.AssetName.from_raw_bytes(Buffer.from(u.slice(56), "hex")), q);
    return CML.Value.new(lovelace, ma);
  };
  const LOGIC = logicRewardAddress("Preprod", "pay");
  const adapterReward = CML.RewardAddress.new(0, CML.Credential.new_script(CML.ScriptHash.from_hex(k(0x0a)))).to_address().to_bech32();
  const orderAddr = CML.EnterpriseAddress.new(0, CML.Credential.new_script(CML.ScriptHash.from_hex(k(0x0b)))).to_address().to_bech32();
  type Wd = { reward: string; amount?: bigint; redeemer?: string };
  const mkTx = (opts: {
    to?: string; lovelace?: bigint; ttl?: bigint; signer?: string; extraSigner?: string; inputs?: number; carries?: string; pays?: Record<string, bigint>;
    /** Zero withdrawals and their redeemers; by default the shared logic's, naming this vault. */
    withdrawals?: Wd[];
    /** The allowance's spend redeemer constructor (3 = AgentTrade); none by default. */
    spend?: number;
  }) => {
    const ins = CML.TransactionInputList.new();
    for (let i = 0; i < (opts.inputs ?? 1); i++) ins.add(CML.TransactionInput.new(CML.TransactionHash.from_hex("11".repeat(32)), BigInt(i)));
    const outs = CML.TransactionOutputList.new();
    outs.add(CML.TransactionOutput.new(CML.Address.from_bech32(vaultAddr), value(10_000_000n, { [opts.carries ?? allowanceUnit]: 1n })));
    outs.add(CML.TransactionOutput.new(CML.Address.from_bech32(opts.to ?? dest), value(opts.lovelace ?? 5_000_000n, opts.pays ?? {})));
    const body = CML.TransactionBody.new(ins, outs, 200_000n);
    body.set_ttl(opts.ttl ?? 1_000n);
    const req = CML.Ed25519KeyHashList.new();
    req.add(CML.Ed25519KeyHash.from_hex(opts.signer ?? agentPkh));
    if (opts.extraSigner) req.add(CML.Ed25519KeyHash.from_hex(opts.extraSigner));
    body.set_required_signers(req);
    const wds: Wd[] = opts.withdrawals ?? [{ reward: LOGIC, redeemer: logicRedeemer(k(5)) }];
    const ws = CML.TransactionWitnessSet.new();
    const reds = CML.MapRedeemerKeyToRedeemerVal.new();
    const val = (cbor: string) => CML.RedeemerVal.new(CML.PlutusData.from_cbor_hex(cbor), CML.ExUnits.new(0n, 0n));
    if (wds.length) {
      const map = CML.MapRewardAccountToCoin.new();
      // The ledger's order: by credential hash (all of these are scripts).
      const hashOf = (r: string) => CML.RewardAddress.from_address(CML.Address.from_bech32(r))!.payment().as_script()!.to_hex();
      const sorted = [...wds].sort((a, b) => (hashOf(a.reward) < hashOf(b.reward) ? -1 : 1));
      sorted.forEach((w, i) => {
        map.insert(CML.RewardAddress.from_address(CML.Address.from_bech32(w.reward))!, w.amount ?? 0n);
        reds.insert(CML.RedeemerKey.new(CML.RedeemerTag.Reward, BigInt(i)), val(w.redeemer ?? Data.void()));
      });
      body.set_withdrawals(map);
    }
    if (opts.spend !== undefined) reds.insert(CML.RedeemerKey.new(CML.RedeemerTag.Spend, 0n), val(Data.to(new Constr(opts.spend, ["ab".repeat(32)]))));
    if (reds.len()) ws.set_redeemers(CML.Redeemers.new_map_redeemer_key_to_redeemer_val(reds));
    return CML.Transaction.new(body, ws, true).to_cbor_hex();
  };
  const policy: SignerPolicy = {
    agentKeyHash: agentPkh,
    vaultAddress: vaultAddr,
    allowanceUnit,
    destinations: [dest],
    maxTxPerHour: 2,
    maxPerDay: { lovelace: 12_000_000n, [token]: 100n },
    maxTtlMs: 600_000,
    allowCoSigned: false,
    slot: { zeroTime: 0, zeroSlot: 0, slotLength: 1000 },
  };
  const empty = () => ({ signed: [], intents: {} });
  const now = 900_000; // slot 900; ttl 1000 -> 100 s ahead
  it("signs a compliant tx", () => {
    expect(evaluate(policy, empty(), mkTx({}), now)).toMatchObject({ ok: true, out: { lovelace: 5_200_000n } });
  });
  it("accepts exactly the shared logic's zero withdrawal, naming this vault", () => {
    expect(evaluate(policy, empty(), mkTx({ withdrawals: [] }), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/withdrawals/) });
    expect(evaluate(policy, empty(), mkTx({ withdrawals: [{ reward: LOGIC, redeemer: logicRedeemer(k(5)) }, { reward: adapterReward }] }), now)).toMatchObject({ ok: false });
    expect(evaluate(policy, empty(), mkTx({ withdrawals: [{ reward: LOGIC, redeemer: logicRedeemer(k(5)), amount: 1n }] }), now)).toMatchObject({ ok: false });
    // The forwarder would fail, and the agent's collateral with it.
    expect(evaluate(policy, empty(), mkTx({ withdrawals: [{ reward: LOGIC, redeemer: logicRedeemer(k(9)) }] }), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/names another vault/) });
  });
  it("a trade carries the logic's and its app adapter's zero withdrawals, and nothing else", () => {
    const trader: SignerPolicy = { ...policy, apps: [{ adapterReward, orderAddress: orderAddr }] };
    // A trade runs the trade logic, not the payment one.
    const both = [{ reward: logicRewardAddress("Preprod", "trade"), redeemer: logicRedeemer(k(5)) }, { reward: adapterReward }];
    expect(evaluate(trader, empty(), mkTx({ spend: 3, to: orderAddr, withdrawals: [{ reward: LOGIC, redeemer: logicRedeemer(k(5)) }, { reward: adapterReward }] }), now)).toMatchObject({ ok: false });
    expect(evaluate(trader, empty(), mkTx({ spend: 3, to: orderAddr, withdrawals: both }), now)).toMatchObject({ ok: true });
    expect(evaluate(trader, empty(), mkTx({ spend: 3, to: orderAddr, withdrawals: [{ reward: adapterReward }] }), now)).toMatchObject({ ok: false });
    expect(evaluate(trader, empty(), mkTx({ spend: 3, to: orderAddr, withdrawals: [both[0]!] }), now)).toMatchObject({ ok: false });
    const third = CML.RewardAddress.new(0, CML.Credential.new_script(CML.ScriptHash.from_hex(k(0x0c)))).to_address().to_bech32();
    expect(evaluate(trader, empty(), mkTx({ spend: 3, to: orderAddr, withdrawals: [...both, { reward: third }] }), now)).toMatchObject({ ok: false });
  });
  it("refuses unknown destinations, long TTLs, wrong signer, extra inputs", () => {
    expect(evaluate(policy, empty(), mkTx({ to: other }), now).ok).toBe(false);
    expect(evaluate(policy, empty(), mkTx({ ttl: 10_000n }), now).ok).toBe(false);
    expect(evaluate(policy, empty(), mkTx({ signer: k(9) }), now).ok).toBe(false);
    expect(evaluate(policy, empty(), mkTx({ inputs: 2 }), now).ok).toBe(false);
  });
  it("an extra required signer on an ordinary spend doesn't earn the co-signed TTL", () => {
    const co = { ...policy, allowCoSigned: true, maxCoSignedTtlMs: 24 * 3_600_000 };
    expect(evaluate(co, empty(), mkTx({ extraSigner: k(9), ttl: 10_000n }), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/ttl/) });
  });
  it("refuses extra inputs on the co-signed path too", () => {
    const co = { ...policy, allowCoSigned: true };
    expect(evaluate(co, empty(), mkTx({ inputs: 2 }), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/exactly one input/) });
  });
  it("refuses a spend from any allowance other than the configured one", () => {
    expect(evaluate(policy, empty(), mkTx({ carries: otherAllowance }), now)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/does not carry allowance/),
    });
  });
  it("rate-limits repeated max spends (prompt-injection loop)", () => {
    const st = { signed: [{ at: now - 1000, assets: { lovelace: 5_200_000n } }, { at: now - 500, assets: { lovelace: 5_200_000n } }], intents: {} };
    const d = evaluate(policy, st, mkTx({}), now);
    expect(d).toMatchObject({ ok: false });
  });
  it("enforces the daily budget", () => {
    const st = { signed: [{ at: now - 4_000_000, assets: { lovelace: 8_000_000n } }], intents: {} };
    expect(evaluate(policy, st, mkTx({}), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/daily budget/) });
  });
  it("attempts on the same coin count once: the chain can only ever take one of them", () => {
    const first = evaluate(policy, empty(), mkTx({}), now);
    const input = first.ok ? first.input! : "";
    const at = now - 4_000_000;
    const failed = { signed: [{ at, assets: { lovelace: 11_000_000n }, input }, { at, assets: { lovelace: 11_000_000n }, input }], intents: {} };
    expect(evaluate(policy, failed, mkTx({}), now)).toMatchObject({ ok: true });
  });
  it("attempts on other coins still count, each coin at its largest", () => {
    const at = now - 4_000_000;
    const landed = (a: bigint, b: bigint) => ({ signed: [{ at, assets: { lovelace: a }, input: "aa#0" }, { at, assets: { lovelace: b }, input: "aa#0" }], intents: {} });
    expect(evaluate(policy, landed(6_000_000n, 1_000_000n), mkTx({}), now)).toMatchObject({ ok: true });
    expect(evaluate(policy, landed(1_000_000n, 8_000_000n), mkTx({}), now)).toMatchObject({ ok: false, reason: expect.stringMatching(/daily budget: lovelace 8000000 \+ 5200000/) });
    const two = { signed: [{ at, assets: { lovelace: 4_000_000n }, input: "aa#0" }, { at, assets: { lovelace: 4_000_000n }, input: "bb#0" }], intents: {} };
    expect(evaluate(policy, two, mkTx({}), now)).toMatchObject({ ok: false });
  });
  it("counts native tokens against their own daily budget", () => {
    expect(evaluate(policy, empty(), mkTx({ pays: { [token]: 60n } }), now)).toMatchObject({
      ok: true,
      out: { lovelace: 5_200_000n, [token]: 60n },
    });
    const st = { signed: [{ at: now - 4_000_000, assets: { lovelace: 1n, [token]: 60n } }], intents: {} };
    expect(evaluate(policy, st, mkTx({ pays: { [token]: 60n } }), now)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/daily budget: .*746f6b 60 \+ 60 > 100/),
    });
  });
  it("refuses an asset that has no daily limit (deny by default)", () => {
    const stray = k(9) + "00";
    expect(evaluate(policy, empty(), mkTx({ pays: { [stray]: 1n } }), now)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/has no daily limit/),
    });
  });
});

describe("config changes (mirror of owner_manage)", () => {
  const cfg = { owners: [k(10), k(11), k(12)], threshold: 2n, paused: false, maxTxValidityMs: 600_000n, apps: [], holdMs: 0n };
  it("the threshold may make any valid change", () => {
    expect(configChangeProblems(cfg, { ...cfg, threshold: 3n }, [k(10), k(11)])).toEqual([]);
  });
  it("one owner may pause an unpaused vault, and nothing else", () => {
    expect(configChangeProblems(cfg, { ...cfg, paused: true }, [k(12)])).toEqual([]);
    expect(configChangeProblems(cfg, { ...cfg, paused: true, threshold: 1n }, [k(12)])).toHaveLength(1);
    expect(configChangeProblems(cfg, { ...cfg, paused: true, owners: [k(10), k(11), k(13)] }, [k(12)])).toHaveLength(1);
    expect(configChangeProblems({ ...cfg, paused: true }, cfg, [k(12)])).toHaveLength(1); // unpause
    expect(configChangeProblems({ ...cfg, paused: true }, { ...cfg, paused: true }, [k(12)])).toHaveLength(1);
  });
  it("a non-owner's signature counts for nothing", () => {
    expect(configChangeProblems(cfg, { ...cfg, paused: true }, [k(13)])).toHaveLength(1);
  });
});
