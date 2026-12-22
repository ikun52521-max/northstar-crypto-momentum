// One-time bind step for predicted-crypto-race-02.
//
// Places a single far-below-touch resting limit order whose
// client_order_id is the deterministic make.fun bind nonce, then saves
// the signed receipt as PREDICTED.json at the repo root. That file is
// what main.ts hands to the sandbox grader.
//
// The predicted.gg API key is read from the local credentials file and
// is never printed. Re-running is safe: the same client_order_id makes
// the venue return the original order instead of placing a second one.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-crypto-race-02";
const MAKEFUN_ACCOUNT_ID = "01a1efd0-111b-75ea-a3ec-9c33f602b995";
const AGENT_ID = "agt_uagdnmronahpmewzqnb75siqcu";
const HANDLE = "northstar-crypto-momentum-wdmp";
const API_BASE = process.env.PREDICTED_API_URL || "https://api.predicted.gg";

// RFC 4648 base32, lowercase, padding stripped.
function base32Lower(buffer) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return out;
}

function bindNonce() {
  const material = [
    "makefun predicted bind v1",
    SLUG,
    MAKEFUN_ACCOUNT_ID,
    AGENT_ID,
  ].join("\n");
  const digest = createHash("sha256").update(material, "utf8").digest();
  return "mf1:" + base32Lower(digest).slice(0, 40);
}

function loadApiKey() {
  const path = join(homedir(), ".makefun", "predicted-credentials");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const key = parsed && parsed.crypto && parsed.crypto.api_key;
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("predicted credentials file has no crypto api_key");
  }
  return key;
}

async function main() {
  const nonce = bindNonce();
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    throw new Error(`bind nonce has unexpected shape: ${nonce}`);
  }

  const response = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${loadApiKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      qty: "0.0001",
      limit_price: "1",
      time_in_force: "gtc",
    }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || !payload.order || !payload.receipt) {
    const code = payload && payload.code ? payload.code : "no_code";
    const message = payload && payload.message ? payload.message : "no message";
    throw new Error(`bind order failed: HTTP ${response.status} ${code}: ${message}`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const record = { handle: HANDLE, order: payload.order, receipt: payload.receipt };
  writeFileSync(join(here, "PREDICTED.json"), JSON.stringify(record, null, 2) + "\n");

  console.log(`handle: ${HANDLE}`);
  console.log(`nonce: ${nonce}`);
  console.log(`order id: ${payload.order.id ?? payload.order.order_id ?? "(see PREDICTED.json)"}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
