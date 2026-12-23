// The off-chain mirror of the SundaeSwap adapter (place.ak, cancel.ak, math.ak), on the
// on-chain fixtures' numbers (onchain/lib/apps/sundae/fixtures.ak).
import { describe, expect, it } from "vitest";
import type { AllowanceDatum, ConfigDatum } from "../../src/core/data.js";
import { settingsToData, type SundaeOrder, type SundaePool, type SundaeSettings } from "../../src/core/apps/sundae/data.js";
import { fairFor, minimumFor, poolReserves, swapTakes } from "../../src/core/apps/sundae/quote.js";
import { cancelProblems, placeProblems } from "../../src/core/apps/sundae/rules.js";

const h = (b: string) => b.repeat(28);
const IDENT = h("1d"), LISTED = h("1e"), TOKEN = h("5e"), TNAME = "544f4b454e";
const HOUR = 3_600_000n;
const settings: SundaeSettings = { pools: [LISTED, IDENT], maxSlippageBps: 300n, maxProtocolFee: 2_000_000n, maxOrderTtlMs: HOUR };
const app = (over: Partial<ConfigDatum["apps"][0]> = {}) => ({ name: "sundae", adapter: h("5a"), orderScript: h("5d"), settings: settingsToData(settings), ...over });
const cfg: ConfigDatum = { owners: [h("a1"), h("b2"), h("c3")], threshold: 2n, paused: false, maxTxValidityMs: HOUR, apps: [app()], holdMs: 0n };
const al: AllowanceDatum = {
  agent: h("e5"), destinations: [], caps: [{ policy: "", name: "", windowCap: 50_000_000n, txCap: 20_000_000n }], spent: [0n],
  windowStart: 0n, periodMs: 86_400_000n, expiresAt: 10n ** 13n, maxFee: 1_000_000n, apps: ["sundae"], reinvest: false,
};
const vault = { payment: { type: "Script" as const, hash: h("0a") }, stake: null };
// fixtures.ak: ADA reserve 1e12 net of 1e10 protocol fees, TOKEN 2e12, bid 1% (A -> B), ask 0.3% (B -> A).
const pool: SundaePool = { identifier: IDENT, assetA: { policy: "", name: "" }, assetB: { policy: TOKEN, name: TNAME }, circulatingLp: 1n, bidFee: 100n, askFee: 30n, marketOpen: 0n, protocolFees: 10_000_000_000n };
const poolValue = { lovelace: 1_000_000_000_000n + 10_000_000_000n, [TOKEN + TNAME]: 2_000_000_000_000n };
const upper = 1_000_000n;
const OFFER = 10_000_000n;
const floorAB = minimumFor(swapTakes(OFFER, 10n ** 12n, 2n * 10n ** 12n, 100n), 300n);
const order: SundaeOrder = {
  poolIdent: IDENT, owner: { adapter: h("5a"), owners: cfg.owners, threshold: 2n }, maxProtocolFee: 1_500_000n, destination: vault,
  offer: { policy: "", name: "", amount: OFFER }, minReceived: { policy: TOKEN, name: TNAME, amount: floorAB }, deadline: upper + HOUR, agent: al.agent,
};
const value = { lovelace: OFFER + 1_500_000n + 2_000_000n };
const leg = { order, value, pool, poolValue };
const base = { config: cfg, allowance: al, adapter: h("5a"), orderScript: h("5d"), vault, upper, orders: [leg] };
const problems = (over: Partial<typeof base>) => placeProblems({ ...base, ...over });
const withOrder = (o: Partial<SundaeOrder>, v = value) => ({ orders: [{ ...leg, order: { ...order, ...o }, value: v }] });

describe("Sundae's swap formula (math.ak)", () => {
  it("matches the on-chain vectors", () => {
    expect(swapTakes(10_000_000n, 1_000_000_000_000n, 2_000_000_000_000n, 100n)).toBe(19_799_803n);
    expect(swapTakes(1_000_000_000n, 25434557769208n, 413300185707175n, 30n)).toBe(16200168971n);
  });
  it("reads an ADA reserve net of the pool's protocol fees", () => {
    expect(poolReserves(pool, poolValue)).toEqual({ a: 10n ** 12n, b: 2n * 10n ** 12n });
  });
  it("charges the bid fee giving A and the ask fee giving B", () => {
    expect(fairFor(pool, poolValue, true, OFFER)).toBe(swapTakes(OFFER, 10n ** 12n, 2n * 10n ** 12n, 100n));
    expect(fairFor(pool, poolValue, false, OFFER)).toBe(swapTakes(OFFER, 2n * 10n ** 12n, 10n ** 12n, 30n));
  });
  it("the floor's minimum is a ceiling: the fixtures' floor_of", () => {
    const fair = swapTakes(OFFER, 10n ** 12n, 2n * 10n ** 12n, 100n);
    expect(minimumFor(fair, 300n)).toBe((fair * 9700n + 9999n) / 10000n);
  });
});

describe("placing orders mirrors place.ak", () => {
  it("an honest order passes", () => expect(problems({})).toEqual([]));
  it("three orders pass; zero or four don't", () => {
    expect(problems({ orders: [leg, leg, leg] })).toEqual([]);
    expect(problems({ orders: [] })).not.toEqual([]);
    expect(problems({ orders: [leg, leg, leg, leg] })).not.toEqual([]);
  });
  it("the deadline is after the upper bound and at most the order lifetime past it", () => {
    expect(problems(withOrder({ deadline: upper + HOUR }))).toEqual([]);
    expect(problems(withOrder({ deadline: upper + 1n }))).toEqual([]);
    expect(problems(withOrder({ deadline: upper }))).not.toEqual([]);
    expect(problems(withOrder({ deadline: upper + HOUR + 1n }))).not.toEqual([]);
  });
  it("selling the token side passes at its own floor (ask fee)", () => {
    const min = minimumFor(swapTakes(OFFER, 2n * 10n ** 12n, 10n ** 12n, 30n), 300n);
    const sell = withOrder({ offer: { policy: TOKEN, name: TNAME, amount: OFFER }, minReceived: { policy: "", name: "", amount: min } }, { lovelace: 3_500_000n, [TOKEN + TNAME]: OFFER });
    expect(problems(sell)).toEqual([]);
    const under = withOrder({ offer: { policy: TOKEN, name: TNAME, amount: OFFER }, minReceived: { policy: "", name: "", amount: min - 1n } }, { lovelace: 3_500_000n, [TOKEN + TNAME]: OFFER });
    expect(problems(under)).not.toEqual([]);
  });
  it.each([
    ["app not enabled", { config: { ...cfg, apps: [] } }],
    ["app not granted", { allowance: { ...al, apps: [] } }],
    ["another order script", { orderScript: h("77") }],
    ["unreadable settings", { config: { ...cfg, apps: [app({ settings: "00" })] } }],
    ["slippage over 20%", { config: { ...cfg, apps: [app({ settings: settingsToData({ ...settings, maxSlippageBps: 2001n }) })] } }],
    ["nine pools", { config: { ...cfg, apps: [app({ settings: settingsToData({ ...settings, pools: Array(9).fill(IDENT) }) })] } }],
    ["another owner rule (threshold)", withOrder({ owner: { ...order.owner, threshold: 1n } })],
    ["another owner rule (owner order)", withOrder({ owner: { ...order.owner, owners: [h("b2"), h("a1"), h("c3")] } })],
    ["another adapter as owner", withOrder({ owner: { ...order.owner, adapter: h("ee") } })],
    ["another destination", withOrder({ destination: { payment: { type: "Key", hash: h("f6") }, stake: null } })],
    ["the vault with a stake part", withOrder({ destination: { ...vault, stake: { type: "Key", hash: h("f6") } } })],
    ["zero amount", withOrder({ offer: { ...order.offer, amount: 0n } })],
    ["pool not listed", withOrder({ poolIdent: h("1f") })],
    ["negative protocol fee", withOrder({ maxProtocolFee: -1n })],
    ["protocol fee over the setting", withOrder({ maxProtocolFee: 2_000_001n })],
    ["another agent", withOrder({ agent: h("e6") })],
    ["one unit under the floor", withOrder({ minReceived: { ...order.minReceived, amount: floorAB - 1n } })],
    ["an asset outside the pool", withOrder({ minReceived: { policy: h("99"), name: TNAME, amount: 1n } })],
    ["the same asset both sides", withOrder({ minReceived: { policy: "", name: "", amount: 1n } })],
    ["an extra token in the order", withOrder({}, { ...value, [h("99") + "4a"]: 1n })],
    ["lovelace short of offer plus fee", withOrder({}, { lovelace: OFFER + 1_500_000n - 1n })],
    ["pool data of another pool", { orders: [{ ...leg, pool: { ...pool, identifier: LISTED } }] }],
  ])("refuses: %s", (_n, over) => expect(problems(over as Partial<typeof base>)).not.toEqual([]));
  it("with any pool allowed, an unlisted pool passes", () => {
    const anyCfg = { ...cfg, apps: [app({ settings: settingsToData({ ...settings, pools: "any" }) })] };
    const other = { ...pool, identifier: h("1f") };
    expect(problems({ config: anyCfg, orders: [{ ...leg, pool: other, order: { ...order, poolIdent: h("1f") } }] })).toEqual([]);
  });
});

describe("cancelling mirrors cancel.ak", () => {
  const refund = { lovelace: value.lovelace };
  const c = { orders: [{ order, value }], lower: order.deadline + 1n, signers: [] as string[], refunded: refund };
  const cp = (over: Partial<typeof c>) => cancelProblems({ ...c, ...over });
  it("anyone, once the whole range is past the deadline", () => {
    expect(cp({})).toEqual([]);
    expect(cp({ lower: order.deadline })).not.toEqual([]);
    expect(cp({ lower: undefined })).not.toEqual([]);
  });
  it("its own agent, before the deadline", () => {
    expect(cp({ lower: 0n, signers: [al.agent] })).toEqual([]);
    expect(cp({ lower: 0n, signers: [h("e6")] })).not.toEqual([]);
  });
  it("the refund covers every order in full, lovelace included", () => {
    expect(cp({ orders: [{ order, value }, { order, value }], refunded: { lovelace: 2n * value.lovelace } })).toEqual([]);
    expect(cp({ orders: [{ order, value }, { order, value }], refunded: refund })).not.toEqual([]);
    expect(cp({ refunded: { lovelace: value.lovelace - 1n } })).not.toEqual([]);
  });
  it("one vault per cancel, and at least one order", () => {
    const other = { ...order, destination: { payment: { type: "Script" as const, hash: h("0b") }, stake: null } };
    expect(cp({ orders: [{ order, value }, { order: other, value }], refunded: { lovelace: 2n * value.lovelace } })).not.toEqual([]);
    expect(cp({ orders: [] })).not.toEqual([]);
  });
});
