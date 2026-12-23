#!/usr/bin/env bash
# Every bench_* test, and every whole tx below, must stay under 50% of
# the per-tx execution limit
# (preprod/mainnet PV11: mem 16,500,000 (mainnet) / cpu 10,000,000,000).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/onchain"
"$ROOT/scripts/aiken.sh" raw check 2>/dev/null | jq -r '
  .modules[].tests[] | select(.title|test("^(bench|whole|build)_"))
  | [.title, .status, .execution_units.mem, .execution_units.cpu,
     (.execution_units.mem / 16500000 * 100 | floor), (.execution_units.cpu / 10000000000 * 100 | floor)] | @tsv' |
awk -F'\t' 'BEGIN{bad=0; printf "%-34s %-5s %12s %15s %6s %6s\n","test","stat","mem","cpu","mem%","cpu%"}
  {mem[$1]=$3; cpu[$1]=$4; if($2!="pass") {print "failed: " $1; bad=1}}
  $1 ~ /^bench_/ {printf "%-34s %-5s %12s %15s %5s%% %5s%%\n",$1,$2,$3,$4,$5,$6; if($5>=50||$6>=50) bad=1}
  # A trade runs the forwarder, the logic and one adapter in one tx: each
  # whole_trade_* test runs all three on one max-size tx, less the cost of
  # building that tx in the test (build_trade_*). A cancel runs the adapter
  # alone.
  function check(label, a, b,   tm, tc, m, c) {
    if(!(a in mem) || (b != "" && !(b in mem))) {print "missing bench for " label; bad=1; return}
    tm=mem[a]; tc=cpu[a]
    if(b != "") {tm-=mem[b]; tc-=cpu[b]}
    m=int(tm/16500000*100); c=int(tc/10000000000*100)
    printf "%-34s %-5s %12s %15s %5s%% %5s%%\n",label,"net",tm,tc,m,c
    if(m>=50||c>=50) bad=1
  }
  END{check("trade + minswap (one tx)", "whole_trade_minswap", "build_trade_minswap")
      check("trade + minswap, reinvest", "whole_trade_minswap_reinvest", "build_trade_minswap_reinvest")
      check("trade + sundae (one tx)", "whole_trade_sundae", "build_trade_sundae")
      check("sundae cancel (own tx)", "bench_sundae_cancel_3_orders", "")
      exit bad}'
