import { createServer, type IncomingMessage } from "node:http";
import { connect, providerFromEnv } from "../src/core/provider.js";
import { paywall } from "../src/core/x402.js";

const payTo = process.env.PAY_TO ?? "";
if (!payTo) throw new Error("PAY_TO (the seller's address) is required");
const price = BigInt(Math.round(Number(process.env.PRICE_ADA ?? "1.2") * 1e6));
const port = Number(process.env.PORT ?? 4020);

const lucid = await connect(providerFromEnv());
const wall = paywall({ lucid, payTo, amount: price, description: "The chain's current tip" });

const toRequest = (req: IncomingMessage) => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  return new Request(`http://${req.headers.host ?? `localhost:${port}`}${req.url ?? "/"}`, { method: req.method, headers });
};

const tip = async () => Response.json({ slot: lucid.currentSlot(), at: new Date().toISOString() });

createServer(async (req, res) => {
  const out = req.url === "/tip" ? await wall.handle(toRequest(req), tip) : new Response("not found", { status: 404 });
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}).listen(port, () => console.log(`paid API on http://localhost:${port}/tip for ${Number(price) / 1e6} ADA a call, paid to ${payTo}`));
