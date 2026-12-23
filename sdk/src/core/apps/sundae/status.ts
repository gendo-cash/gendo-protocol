// Where a SundaeSwap order stands: the same reading as Minswap's (the order output spent by a
// scoop pays the vault what it bought; a cancel pays back what it sold), from Blockfrost-shaped
// chain reads. No Lucid.
export { orderStatus, type Get, type OrderStatus } from "../minswap/status.js";
