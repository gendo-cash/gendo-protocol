# Gendo contracts, SDK and signer

Gendo (限度, "limit") lets an AI agent pay and trade from a Cardano wallet inside a budget its owners set. The contract enforces the budget, so a stolen or tricked agent can spend at most what is left of it.

This repository holds every part that touches money or keys. The Gendo app and its server are closed source.

**Status:** testnet (preprod) only, not audited. Don't use it with real funds.

| Folder | What it is |
|---|---|
| `onchain/` | The Aiken contracts: the vault, its budget rules, and the Minswap and SundaeSwap adapters |
| `sdk/` | TypeScript: builds and checks every transaction, and holds the signer's rules (`sdk/src/node/signer/`) |
| `gendo-agent/` | The signer an agent runs. It makes and keeps the agent's key on that machine. On npm as `@gendo-cash/agent` |
| `mcp/` | The tools the signer offers an AI |

## Check it yourself

Needs Node 22+ and `jq`. The Aiken compiler is fetched by the script, pinned and checked against its sha256.

```bash
scripts/aiken.sh build && git diff --exit-code onchain/plutus.json   # the contracts build to the committed scripts
scripts/aiken.sh check                                               # contract tests
scripts/mutate-all.sh                                                # breaks each guard in turn; a test must notice
scripts/budget.sh                                                    # cost of the largest transactions

for d in sdk mcp gendo-agent; do npm ci --prefix $d; done
(cd sdk && npx vitest run test/unit test/emulator --testTimeout=60000)
(cd mcp && npx vitest run)
(cd gendo-agent && ./build.sh && npx vitest run)

scripts/devnet.sh up && (cd sdk && npx vitest run test/yaci --no-file-parallelism)   # attacks on a local chain, needs Docker
```

## License

Apache 2.0
