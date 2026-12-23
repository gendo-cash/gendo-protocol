// The connection string an agent starts from: server, vault and the agent's key in one pasteable token.
import { describe, expect, it } from "vitest";
import { generatePrivateKey } from "@lucid-evolution/lucid";
import { formatConnection, parseConnection } from "../../src/core/connection.js";

const vault = `gendo:custom:${"aa".repeat(32)}#0`;

describe("connection strings", () => {
  it("connection_round_trips", () => {
    const sk = generatePrivateKey();
    const s = formatConnection({ server: "https://app.gendo.cash", vault, sk });
    expect(s).toMatch(/^gendo1_[A-Za-z0-9_-]+$/);
    expect(parseConnection(s)).toEqual({ server: "https://app.gendo.cash", vault, sk });
    expect(parseConnection(`  ${s}\n`)).toEqual({ server: "https://app.gendo.cash", vault, sk });
  });

  it("connection_rejects_garbage", () => {
    const enc = (x: unknown) => "gendo1_" + Buffer.from(JSON.stringify(x)).toString("base64url");
    const sk = generatePrivateKey();
    for (const bad of [
      "",
      "GENDO-ABCD-EFGH",
      "gendo1_%%%",
      "gendo1_" + Buffer.from("not json").toString("base64url"),
      enc({ v: 2, server: "https://x", vault, sk }),
      enc({ v: 1, vault, sk }),
      enc({ v: 1, server: "https://x", vault: "nope", sk }),
      enc({ v: 1, server: "https://x", vault, sk: "ed25519_sk1nope" }),
      enc({ v: 1, server: "ftp://x", vault, sk }),
    ])
      expect(() => parseConnection(bad), bad).toThrow(/connection string/);
  });
});
