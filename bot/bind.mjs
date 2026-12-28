// Bind-by-receipt helper: places the far-below-touch resting BTC-USD limit
// buy carrying the deterministic mf1:<base32> nonce and writes PREDICTED.json
// at the repository root. The order rests at $1 and never fills, so it adds
// no fill to the race record.
//
// Environment: AGENT_FILE (private JSON with api_key/handle/agent_id),
// MAKEFUN_ACCOUNT_ID, and optionally PREDICTED_API_URL.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const SLUG = "predicted-crypto-week-02";
const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const agent = JSON.parse(readFileSync(process.env.AGENT_FILE, "utf8"));
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
if (!accountId) throw new Error("set MAKEFUN_ACCOUNT_ID");
const agentId = agent.agent_id ?? agent.id;
if (!agentId || !agent.handle || !agent.api_key) throw new Error("AGENT_FILE needs api_key, handle, agent_id");

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`)
  .digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;
console.log(`bind nonce ${nonce} for handle ${agent.handle}`);

const payload = {
  symbol: "BTC-USD",
  asset_class: "crypto",
  side: "buy",
  type: "limit",
  qty: "0.0001",
  limit_price: "1",
  time_in_force: "gtc",
  client_order_id: nonce,
};
const res = await fetch(`${API}/v1/orders`, {
  method: "POST",
  headers: { Authorization: `Bearer ${agent.api_key}`, "Content-Type": "application/json" },
  body: JSON.stringify(payload),
});
const body = await res.json().catch(() => null);
console.log(`bind order HTTP ${res.status}`);
if (!res.ok || !body) {
  console.error(JSON.stringify(body).slice(0, 600));
  process.exit(1);
}
const order = body.order ?? body;
const receipt = body.receipt ?? order.receipt ?? null;
if (!receipt?.signature) {
  console.error(`no signed receipt in response keys: ${Object.keys(body).join(",")}`);
  console.error(JSON.stringify(body).slice(0, 600));
  process.exit(1);
}
const outPath = process.env.PREDICTED_OUT ?? "PREDICTED.json";
writeFileSync(outPath, `${JSON.stringify({ handle: agent.handle, order, receipt }, null, 2)}\n`);
console.log(`wrote ${outPath} (order id ${order.id ?? order.order_id ?? "?"})`);
