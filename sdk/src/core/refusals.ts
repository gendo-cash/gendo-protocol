// Refusals the owners are shown: the agent reached for something its policy doesn't allow. Operational
// refusals (no collateral, a window boundary, a fee) are the operator's business and aren't reported.
export const REPORTED_REFUSALS: ReadonlySet<string> = new Set([
  "DESTINATION",
  "TX_CAP",
  "WINDOW_CAP",
  "UNCAPPED_ASSET",
  "APP",
  "SIGNER_REFUSED",
  "SCRIPT_OR_LEDGER",
  "BATCH_DUPLICATE",
]);
