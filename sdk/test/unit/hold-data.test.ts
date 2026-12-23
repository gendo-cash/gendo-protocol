// The hold length in the config, the held-payment datum, Release and Cancel, and the limits mirror's rules for holds.
import { currentLogics } from "../../src/core/logic.js";
import { describe, expect, it } from "vitest";
import { Constr, Data } from "@lucid-evolution/lucid";
import {
  configFromData, configToData, heldFromData, heldToData, spendRedeemer, MAX_RELEASE_FEE,
  type AllowanceDatum, type ConfigDatum, type HeldDatum,
} from "../../src/core/data.js";
import { configChangeProblems, nextAllowance, wellFormedProblems, LimitError } from "../../src/core/limits.js";
import { allowanceName } from "../../src/core/vault.js";

const k = (n: number) => n.toString(16).padStart(2, "0").repeat(28);
const key = (n: number) => ({ payment: { type: "Key" as const, hash: k(n) }, stake: null });

const base: AllowanceDatum = {
  agent: k(1),
  destinations: [key(2)],
  caps: [{ policy: "", name: "", windowCap: 50n, txCap: 20n }],
  spent: [0n],
  windowStart: 1000n,
  periodMs: 1000n,
  expiresAt: 100_000n,
  maxFee: 5n,
  apps: [], reinvest: false,
};
const cfg: ConfigDatum = { owners: [k(7), k(8)], threshold: 2n, paused: false, maxTxValidityMs: 600n, apps: [], holdMs: 120n };
const args = { datum: base, config: cfg, fee: 1n, lower: 1010n, upper: 1020n, payTo: [], held: [] };
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as LimitError).code;
  }
};

describe("v3 data", () => {
  it("held_round_trips", () => {
    const h: HeldDatum = {
      payee: { payment: { type: "Key", hash: k(3) }, stake: { type: "Key", hash: k(4) } },
      releaseAfter: 1_767_225_600_000n,
      agent: k(1),
      allowance: "ab".repeat(28),
      intentHash: "1e".repeat(32),
      releaseFee: 500_000n,
    };
    expect(heldFromData(heldToData(h))).toEqual(h);
  });
  it("config_round_trips_with_hold", () => {
    expect(configFromData(configToData(cfg))).toEqual({ ...cfg, logics: currentLogics() });
    expect((Data.from(configToData(cfg)) as Constr<Data>).fields).toHaveLength(8);
  });
  it("release_and_cancel_redeemer_indices", () => {
    const at = (cbor: string) => (Data.from(cbor) as Constr<Data>);
    expect(at(spendRedeemer({ kind: "Release" }))).toMatchObject({ index: 4, fields: [] });
    expect(at(spendRedeemer({ kind: "Cancel" }))).toMatchObject({ index: 5, fields: [] });
  });
});

describe("v3 limits mirror", () => {
  it("empty_destinations_well_formed", () => {
    expect(wellFormedProblems({ ...base, destinations: [] })).toEqual([]);
  });
  it("pause_only_keeps_hold", () => {
    expect(configChangeProblems(cfg, { ...cfg, paused: true }, [k(7)])).toEqual([]);
    expect(configChangeProblems(cfg, { ...cfg, paused: true, holdMs: 0n }, [k(7)])).not.toEqual([]);
  });
  it("next_allowance_accepts_held_untrusted", () => {
    const next = nextAllowance({ ...args, delta: { lovelace: 10n }, held: [{ payee: key(9), releaseAfter: 1020n + 120n, releaseFee: 500_000n, lovelace: 3_500_000n }] });
    expect(next.spent).toEqual([10n]);
  });
  it("next_allowance_rejects_early_release", () => {
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, held: [{ payee: key(9), releaseAfter: 1020n + 119n, releaseFee: 500_000n, lovelace: 3_500_000n }] }))).toBe("TIME");
  });
  it("next_allowance_rejects_script_payee", () => {
    const script = { payment: { type: "Script" as const, hash: k(9) }, stake: null };
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, held: [{ payee: script, releaseAfter: 2000n, releaseFee: 500_000n, lovelace: 3_500_000n }] }))).toBe("DESTINATION");
  });
  it("next_allowance_rejects_untrusted_direct", () => {
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, payTo: [key(9)] }))).toBe("DESTINATION");
  });
  it("release_fee_at_cap_ok_over_cap_refused", () => {
    const held = (releaseFee: bigint, lovelace = 3_500_000n) => [{ payee: key(9), releaseAfter: 2000n, releaseFee, lovelace }];
    expect(nextAllowance({ ...args, delta: { lovelace: 10n }, held: held(MAX_RELEASE_FEE) }).spent).toEqual([10n]);
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, held: held(MAX_RELEASE_FEE + 1n) }))).toBe("FEE");
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, held: held(-1n) }))).toBe("FEE");
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 10n }, held: held(500_000n, 400_000n) }))).toBe("FEE");
  });
  it("held still counts against the caps", () => {
    expect(code(() => nextAllowance({ ...args, delta: { lovelace: 21n }, held: [{ payee: key(9), releaseAfter: 2000n, releaseFee: 500_000n, lovelace: 3_500_000n }] }))).toBe("TX_CAP");
  });
});

// Golden CBOR from Aiken (onchain/lib/apps/minswap/golden.test.ak), byte for byte.
const GOLDEN_HELD = "D8799FD8799FD8799F581C7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7B7BFFD8799FD8799FD8799F581C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8C8CFFFFFFFF1B0000019B771C9300581CE5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5E5581C0A542983C19D590B07B08D37BA02455EE8149351A68FE9C08A97B31E58201E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1E1A0007A120FF";
describe("v3 encodings match Aiken", () => {
  const same = (sdk: string, golden: string) => expect(Data.from(sdk)).toEqual(Data.from(golden.toLowerCase()));
  it("held datum", () => {
    const h: HeldDatum = {
      payee: { payment: { type: "Key", hash: "7b".repeat(28) }, stake: { type: "Key", hash: "8c".repeat(28) } },
      releaseAfter: 1_767_225_600_000n + 3_600_000n + 600_000n + 120_000n,
      agent: "e5".repeat(28),
      allowance: allowanceName({ txHash: "11".repeat(32), outputIndex: 77 }),
      intentHash: "1e".repeat(32),
      releaseFee: 500_000n,
    };
    same(heldToData(h), GOLDEN_HELD);
  });
  it("release and cancel redeemers", () => {
    same(spendRedeemer({ kind: "Release" }), "D87D80");
    same(spendRedeemer({ kind: "Cancel" }), "D87E80");
  });
});
