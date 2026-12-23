// Vaults from before the current code. Their code is fixed on chain, so they can't gain new
// features; their owners can only move everything into a current vault (owner.moveToCurrentVault).
// This keeps each old compiled validator so their ids still derive their address:
// - version 1 (gendo a211626): before apps; four-field config, eight-field allowances.
// - version 2 (gendo 79afdad): apps, before holds; five-field config, nine-field allowances.
// - version 3 (gendo 7df870a): holds, one validator per vault; six-field config and nine-field allowances.
// - version 4: the current code (a forwarder per vault and a guard; the rules in the shared logics, which the
//   config names and the owners may switch); config gains `logics` and `pending` (eight fields), allowances
//   gain `reinvest` (ten fields).
import { Constr, Data, type Network } from "@lucid-evolution/lucid";
import { allowanceFromData, allowanceToPlutus, configFromData, configFromFields, configToData, type AllowanceDatum, type ConfigDatum } from "./data.js";
import v1 from "./legacy/vault-v1.json" with { type: "json" };
import v2 from "./legacy/vault-v2.json" with { type: "json" };
import v3 from "./legacy/vault-v3.json" with { type: "json" };
import { makeVault, vaultFromCode, type OutRef, type Vault, type VaultId } from "./vault.js";

export type VaultVersion = 1 | 2 | 3 | 4;

/** The version every new vault runs. */
export const CURRENT_VERSION: VaultVersion = 4;

export const makeVaultV1 = (network: Network, seed: OutRef): Vault => vaultFromCode(network, seed, v1.compiledCode);
export const makeVaultV2 = (network: Network, seed: OutRef): Vault => vaultFromCode(network, seed, v2.compiledCode);
export const makeVaultV3 = (network: Network, seed: OutRef): Vault => vaultFromCode(network, seed, v3.compiledCode);

/** Which code a saved vault runs: the current one (4) or an older one; undefined if its id names none. */
export function vaultVersionOf(id: VaultId, policy: string): { version: VaultVersion; vault: Vault } | undefined {
  const current = makeVault(id.network, id.seed);
  if (current.hash === policy) return { version: 4, vault: current };
  const three = makeVaultV3(id.network, id.seed);
  if (three.hash === policy) return { version: 3, vault: three };
  const two = makeVaultV2(id.network, id.seed);
  if (two.hash === policy) return { version: 2, vault: two };
  const one = makeVaultV1(id.network, id.seed);
  return one.hash === policy ? { version: 1, vault: one } : undefined;
}

/** A version-1 allowance (eight fields), read as a current one with no apps. */
export function allowanceFromDataV1(cbor: string): AllowanceDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 8) throw new Error("not a version-1 AllowanceDatum");
  return allowanceFromData(Data.to(new Constr(0, [...c.fields, []])));
}

/** A version-2 or version-3 allowance's datum (nine fields: before `reinvest`). */
export const allowanceToDataV3 = (a: AllowanceDatum): string => {
  const c = allowanceToPlutus(a);
  return Data.to(new Constr(0, c.fields.slice(0, 9)));
};

/** A version-1 config (four fields), read as a current one with no apps and no hold. */
export function configFromDataV1(cbor: string): ConfigDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 4) throw new Error("not a version-1 ConfigDatum");
  return { logics: [], ...configFromFields([...c.fields, [], 0n]) };
}

/** A version-2 config (five fields), read as a current one with no hold. Allowances are unchanged in v3. */
export function configFromDataV2(cbor: string): ConfigDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 5) throw new Error("not a version-2 ConfigDatum");
  return { logics: [], ...configFromFields([...c.fields, 0n]) };
}

/** A version-3 config (six fields: no logics), read as a current one naming none. */
export function configFromDataV3(cbor: string): ConfigDatum {
  const c = Data.from(cbor) as Constr<Data>;
  if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 6) throw new Error("not a version-3 ConfigDatum");
  return { logics: [], ...configFromFields(c.fields) };
}

/** A config as version 3 wrote it: the current one without its logics and pending switch (six fields). */
export function configToDataV3(c: ConfigDatum): string {
  const d = Data.from(configToData(c)) as Constr<Data>;
  return Data.to(new Constr(0, d.fields.slice(2)));
}

/** Any version's config, by its shape: eight fields (current), six (v3), five (v2) or four (v1). */
export function anyConfigFromData(cbor: string): ConfigDatum {
  const n = (Data.from(cbor) as Constr<Data>).fields?.length;
  return n === 8 ? configFromData(cbor) : n === 6 ? configFromDataV3(cbor) : n === 5 ? configFromDataV2(cbor) : configFromDataV1(cbor);
}
