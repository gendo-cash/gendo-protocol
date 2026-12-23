//// SundaeSwap V3's swap formula, from sundae-contracts@be33466b
//// (lib/calculation/swap.ak `swap_takes`), reduced to the amount received:
////
////   difference = 10000 - fees_per_10_thousand
////   takes = (pool_take * difference * order_give)
////             / (pool_give * 10000 + order_give * difference)
////
//// with integer division, as upstream. `fee_per_10k` is the pool's bid fee
//// when giving the pool's first asset and its ask fee otherwise; the caller
//// picks it, and the reserves, as SundaeSwap's `process.ak` does.

pub fn swap_takes(
  give: Int,
  give_reserve: Int,
  take_reserve: Int,
  fee_per_10k: Int,
) -> Int {
  let difference = 10000 - fee_per_10k
  take_reserve * difference * give / (
    give_reserve * 10000 + give * difference
  )
}

test swap_takes_vector() {
  // 10 ADA into 1M ADA / 2M TOKEN at 1%: 2e12 * 9900 * 1e7 / (1e16 + 9.9e10).
  swap_takes(10_000_000, 1_000_000_000_000, 2_000_000_000_000, 100) == 19_799_803
}

test swap_takes_matches_minswaps_vector() {
  // The same constant-product formula; Minswap's published vector
  // (minswap-dex-v2@c3293ad math.ak test_calculate_amount_out).
  swap_takes(1_000_000_000, 25434557769208, 413300185707175, 30) == 16200168971
}
