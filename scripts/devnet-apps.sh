#!/usr/bin/env bash
# Devnet setup: the shared logic (reference copy, registration) and the stand-in for Minswap (fixture pool, adapter and expired-cancel registrations). Idempotent.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/sdk" && VAULT_NETWORK=Custom npx tsx scripts/devnet-apps.ts
