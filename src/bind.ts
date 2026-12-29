// Bind-by-receipt helper for make.fun bounty predicted-crypto-week-02.
// Places ONE far-below-touch resting limit order whose client_order_id is the
// deterministic mf1: bind nonce, then writes PREDICTED.json at the repo root
// as {"handle": ..., "order": {...}, "receipt": {...}}.
//
// Run ONLY after the agent is claimed by its owner. This places a real
// (paper) resting order on predicted.gg — it should never fill (price is
// far below touch), but it is still an order, so it is not run by default.
//
// Required env:
//   CT_API_KEY          venue bearer key (secret; never commit/print)
//   AGENT_HANDLE        e.g. hayes-aurora-compass
//   MAKEFUN_ACCOUNT_ID  entrant's make.fun account id
//   AGENT_ID            predicted.gg agent id (from GET /v1/agents/<handle>)
// Optional env:
//   CT_BASE_URL  default https://api.predicted.gg
//   BIND_SYMBOL  default BTC-USD
//   BIND_PRICE   default 1000 (far below BTC touch; resting, never fills)
//   BIND_QTY     default 0.001
//   DRY_RUN=1    print the computed nonce and order body, send nothing
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const SLUG = "predicted-crypto-week-02";
const BASE_URL = (process.env.CT_BASE_URL ?? "https://api.predicted.gg").replace(/\/$/, "");
const DRY_RUN = process.env.DRY_RUN === "1";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

// RFC 4648 base32, lowercase, unpadded.
function base32Lower(buf: Buffer): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(makefunAccountId: string, agentId: string): string {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${SLUG}\n${makefunAccountId}\n${agentId}`)
    .digest();
  // 40 chars = first 25 bytes of the digest in base32.
  return `mf1:${base32Lower(digest.subarray(0, 25))}`;
}

async function main(): Promise<void> {
  const handle = required("AGENT_HANDLE");
  const nonce = bindNonce(required("MAKEFUN_ACCOUNT_ID"), required("AGENT_ID"));
  const orderBody = {
    client_order_id: nonce,
    symbol: process.env.BIND_SYMBOL ?? "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    qty: process.env.BIND_QTY ?? "0.001",
    type: "limit",
    limit_price: process.env.BIND_PRICE ?? "1000",
    time_in_force: "gtc",
  };

  if (DRY_RUN) {
    console.log(JSON.stringify({ dry_run: true, handle, order: orderBody }, null, 2));
    return;
  }

  const apiKey = required("CT_API_KEY");
  const res = await fetch(`${BASE_URL}/v1/orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(orderBody),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text) as { order?: unknown; receipt?: unknown };
  if (!data.order || !data.receipt) {
    throw new Error(`unexpected response shape, keys: ${Object.keys(data).join(",")}`);
  }
  const out = new URL("../PREDICTED.json", import.meta.url).pathname;
  writeFileSync(out, JSON.stringify({ handle, order: data.order, receipt: data.receipt }, null, 2) + "\n");
  console.log(`PREDICTED.json written for handle ${handle} (bind nonce ${nonce})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(String(e));
    process.exit(1);
  });
}
