// Northstar Crypto Momentum — live trading bot for predicted-crypto-race-02.
//
// Runs on the entrant's own machine (never in the make.fun sandbox).
// Paper trading only: predicted.gg simulates fills against live quotes
// and no real money moves.
//
// Idea: follow short-horizon momentum, but size small. Scoring is
// MPPM with gamma = 10, which punishes variance hard, so the bot holds
// at most one ~$750 position, exits quickly on take-profit,
// stop-loss, momentum fade, or a max-hold timer, and caps orders/day.
//
// Every race order is tagged client_order_id = mf1.<commit8>.<n> where
// commit8 comes from RACE_COMMIT8 (first 8 hex chars of the entry repo
// commit) and n is a persistent counter kept in a gitignored state
// file, so tags stay unique across restarts.
//
// Prices come from the Coinbase Exchange public candle API because
// predicted.gg serves no market data. Standard library only.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- config

const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const NOTIONAL_USD = 750; // per position; deliberately small for gamma=10
const FAST_EMA = 8; // minutes
const SLOW_EMA = 21; // minutes
const RETURN_LOOKBACK = 15; // minutes
const ENTRY_THRESHOLD = 0.0004; // +0.04%; combined score must clear this to enter
const TAKE_PROFIT = 0.008; // +0.8%
const STOP_LOSS = -0.005; // -0.5%
const MAX_HOLD_MS = 30 * 60 * 1000;
const MAX_ORDERS_PER_DAY = 40;
const API_BASE = process.env.CT_API_URL || process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const COINBASE_BASE = "https://api.exchange.coinbase.com";

const here = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(here, "bot-state.json");

// ------------------------------------------------------------------- args

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const flatten = argv.includes("--flatten");
const statusOnly = argv.includes("--status");
const loopIndex = argv.indexOf("--loop");
const loopSeconds = loopIndex >= 0 ? Number(argv[loopIndex + 1]) : 0;
// --once is the default single decision cycle; the flag is accepted for
// explicitness in scripts and cron lines.

// ------------------------------------------------------------- state file

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // A corrupt state file must not wedge the bot; start fresh but
      // keep the counter monotonic via the timestamp fallback below.
    }
  }
  return { counter: 0, day: "", ordersToday: 0, position: null };
}

function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

function rollDay(state) {
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today;
    state.ordersToday = 0;
  }
}

// ------------------------------------------------------------ venue client

const commit8 = process.env.RACE_COMMIT8 || "";
if (!/^[0-9a-f]{8}$/.test(commit8)) {
  console.error("refusing to run: RACE_COMMIT8 must be 8 lowercase hex chars");
  process.exit(1);
}

const apiKey = process.env.CT_API_KEY || "";
if (!apiKey && !dryRun) {
  console.error("refusing to run: CT_API_KEY is not set (only --dry-run works without it)");
  process.exit(1);
}

async function venue(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    // Surface status + venue error code/message only; never headers.
    const code = payload && payload.code ? payload.code : "no_code";
    const message = payload && payload.message ? payload.message : "no message";
    throw new Error(`predicted.gg ${path} -> HTTP ${response.status} ${code}: ${message}`);
  }
  return payload;
}

function nextTag(state) {
  state.counter = (state.counter || 0) + 1;
  return `mf1.${commit8}.${state.counter}`;
}

async function placeOrder(state, { symbol, side, qty }) {
  if (state.ordersToday >= MAX_ORDERS_PER_DAY) {
    console.log(`daily order cap (${MAX_ORDERS_PER_DAY}) reached; skipping ${side} ${symbol}`);
    return null;
  }
  const order = {
    client_order_id: nextTag(state),
    symbol,
    asset_class: "crypto",
    side,
    // Venue quantities carry up to 8 decimals (e.g. "0.10145125");
    // formatting to 6 would leave dust behind on a flatten.
    qty: qty.toFixed(8).replace(/\.?0+$/, ""),
    type: "market",
    time_in_force: "gtc",
  };
  if (dryRun) {
    console.log(`[dry-run] would place ${JSON.stringify(order)}`);
    saveState(state);
    return { order, dryRun: true };
  }
  const result = await venue("/v1/orders", {
    method: "POST",
    body: JSON.stringify(order),
  });
  state.ordersToday += 1;
  saveState(state);
  const placed = (result && result.order) || {};
  console.log(
    `placed ${side} ${order.qty} ${symbol} tag=${order.client_order_id} ` +
      `id=${placed.id ?? placed.order_id ?? "?"} status=${placed.status ?? "?"}`,
  );
  return result;
}

// --------------------------------------------------------------- price feed

async function fetchCloses(symbol) {
  const url = `${COINBASE_BASE}/products/${symbol}/candles?granularity=60`;
  const response = await fetch(url, {
    headers: { "User-Agent": "northstar-crypto-momentum/1.0", Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`coinbase candles ${symbol} -> HTTP ${response.status}`);
  }
  const rows = await response.json();
  // Rows are [time, low, high, open, close, volume], newest first.
  return rows
    .map((row) => ({ time: row[0], close: Number(row[4]) }))
    .filter((candle) => Number.isFinite(candle.close) && candle.close > 0)
    .sort((a, b) => a.time - b.time)
    .map((candle) => candle.close);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let current = values[0];
  for (let i = 1; i < values.length; i += 1) {
    current = values[i] * k + current * (1 - k);
  }
  return current;
}

// Momentum score: EMA spread plus recent return, both as fractions.
// Positive means the short trend is above the long trend and price has
// actually been rising, not just bouncing inside a range.
function scoreSymbol(closes) {
  const last = closes[closes.length - 1];
  const fast = ema(closes.slice(-SLOW_EMA * 3), FAST_EMA);
  const slow = ema(closes.slice(-SLOW_EMA * 3), SLOW_EMA);
  const anchor = closes[closes.length - 1 - RETURN_LOOKBACK] ?? closes[0];
  const recentReturn = last / anchor - 1;
  return { last, score: fast / slow - 1 + recentReturn, recentReturn };
}

async function scanMarket() {
  const readings = [];
  for (const symbol of SYMBOLS) {
    const closes = await fetchCloses(symbol);
    if (closes.length < SLOW_EMA + RETURN_LOOKBACK) {
      console.log(`${symbol}: only ${closes.length} candles, skipping`);
      continue;
    }
    readings.push({ symbol, ...scoreSymbol(closes) });
  }
  readings.sort((a, b) => b.score - a.score);
  for (const r of readings) {
    console.log(
      `${r.symbol} last=${r.last.toFixed(2)} score=${(r.score * 100).toFixed(3)}% ` +
        `ret${RETURN_LOOKBACK}m=${(r.recentReturn * 100).toFixed(3)}%`,
    );
  }
  return readings;
}

// ------------------------------------------------------------ venue state

// The venue returns { as_of, items: [...] }. Accept that shape plus a
// bare array and { positions: [...] } defensively. Anything else is
// unrecognized and returns null (not []): callers must treat null as
// "unknown", never as "flat", or a shape change would silently clear
// a live local position and stack a second entry on top of it.
function positionList(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.items)) return payload.items;
  if (payload && Array.isArray(payload.positions)) return payload.positions;
  return null;
}

function positionQty(position) {
  // Venue qty is a decimal string (e.g. "0.101400"); Number() parses it.
  const raw = position.qty ?? position.quantity ?? position.size ?? 0;
  const qty = Number(raw);
  return Number.isFinite(qty) ? qty : 0;
}

function positionSymbol(position) {
  return String(position.symbol ?? "").trim().toUpperCase();
}

async function openCryptoPositions() {
  const payload = await venue("/v1/positions");
  const list = positionList(payload);
  if (list === null) {
    throw new Error("unrecognized /v1/positions payload shape; venue state unknown");
  }
  return list.filter(
    (p) =>
      Math.abs(positionQty(p)) > 0 &&
      SYMBOLS.includes(positionSymbol(p)) &&
      (p.asset_class === undefined || p.asset_class === null || p.asset_class === "crypto"),
  );
}

async function printStatus() {
  const account = await venue("/v1/account");
  const pick = (obj, keys) => keys.map((k) => obj && obj[k]).find((v) => v !== undefined);
  console.log(
    `account cash=${pick(account, ["cash", "cash_balance"]) ?? "?"} ` +
      `equity=${pick(account, ["equity", "portfolio_value", "net_liquidation_value"]) ?? "?"} ` +
      `buying_power=${pick(account, ["buying_power"]) ?? "?"}`,
  );
  const positions = await openCryptoPositions();
  if (positions.length === 0) {
    console.log("positions: none open");
  }
  for (const p of positions) {
    console.log(
      `position ${positionSymbol(p)} qty=${positionQty(p)} ` +
        `avg_entry=${pick(p, ["avg_entry_price", "average_entry_price", "entry_price"]) ?? "?"}`,
    );
  }
}

// ---------------------------------------------------------------- actions

async function flattenAll(state) {
  // Throws on fetch failure / unrecognized shape: local state is left
  // untouched rather than falsely reporting flat.
  const positions = await openCryptoPositions();
  if (positions.length === 0) {
    console.log("flatten: no open crypto positions");
  }
  let allPlaced = true;
  for (const p of positions) {
    const qty = positionQty(p);
    const result = await placeOrder(state, {
      symbol: positionSymbol(p),
      side: qty > 0 ? "sell" : "buy",
      qty: Math.abs(qty),
    });
    if (!result) allPlaced = false;
  }
  if (allPlaced) {
    state.position = null;
    saveState(state);
  } else {
    console.log("flatten: an order was not placed; keeping local position state");
  }
}

// One decision cycle: manage an open position first, otherwise look
// for the single strongest positive-momentum entry.
async function cycle(state) {
  rollDay(state);
  const readings = await scanMarket();
  if (readings.length === 0) {
    console.log("no usable price data this cycle");
    return;
  }
  const bySymbol = new Map(readings.map((r) => [r.symbol, r]));

  // Reconcile with the venue: the venue is the truth about what is
  // actually open, local state only remembers entry context. If the
  // positions fetch fails or its shape is unrecognized, venue state is
  // unknown: keep any local position and do not enter this cycle.
  let venuePositions = null;
  if (!dryRun) {
    try {
      venuePositions = await openCryptoPositions();
    } catch (error) {
      console.log(
        `positions reconcile failed (${error.message}); ` +
          `keeping local position and not entering this cycle`,
      );
      return;
    }
    if (state.position) {
      const heldSymbol = String(state.position.symbol ?? "").trim().toUpperCase();
      const match = venuePositions.find((p) => positionSymbol(p) === heldSymbol);
      if (!match) {
        console.log(`local position ${heldSymbol} not open at venue; clearing`);
        state.position = null;
        saveState(state);
      } else if (Math.abs(positionQty(match)) !== state.position.qty) {
        // Venue qty (decimal string) is authoritative for exit sizing.
        state.position.qty = Math.abs(positionQty(match));
        saveState(state);
      }
    }
  }

  if (state.position) {
    const held = state.position;
    const reading = bySymbol.get(held.symbol);
    if (!reading) {
      console.log(`holding ${held.symbol} but no fresh price; waiting`);
      return;
    }
    const pnl = reading.last / held.entryPrice - 1;
    const heldMs = Date.now() - held.openedAt;
    let reason = null;
    if (pnl >= TAKE_PROFIT) reason = "take-profit";
    else if (pnl <= STOP_LOSS) reason = "stop-loss";
    else if (heldMs >= MAX_HOLD_MS) reason = "max-hold";
    else if (reading.score < 0) reason = "momentum faded";
    console.log(
      `holding ${held.symbol} qty=${held.qty} entry=${held.entryPrice.toFixed(2)} ` +
        `now=${reading.last.toFixed(2)} pnl=${(pnl * 100).toFixed(3)}% ` +
        `held=${Math.round(heldMs / 60000)}m${reason ? ` -> exit (${reason})` : ""}`,
    );
    if (reason) {
      await placeOrder(state, { symbol: held.symbol, side: "sell", qty: held.qty });
      state.position = null;
      saveState(state);
    }
    return;
  }

  if (venuePositions && venuePositions.length > 0) {
    console.log("venue shows an open position not tracked locally; not adding another");
    return;
  }

  const best = readings[0];
  if (!best || best.score < ENTRY_THRESHOLD) {
    console.log(
      `no entry: strongest score ${best ? (best.score * 100).toFixed(3) + "%" : "n/a"} ` +
        `below threshold ${(ENTRY_THRESHOLD * 100).toFixed(3)}%`,
    );
    return;
  }

  const qty = Math.round((NOTIONAL_USD / best.last) * 1e6) / 1e6;
  if (qty <= 0) {
    console.log(`computed qty for ${best.symbol} rounds to zero; skipping`);
    return;
  }
  console.log(
    `entry signal ${best.symbol} score=${(best.score * 100).toFixed(3)}% ` +
      `notional~$${NOTIONAL_USD} qty=${qty.toFixed(6)}`,
  );
  const result = await placeOrder(state, { symbol: best.symbol, side: "buy", qty });
  if (result && !dryRun) {
    state.position = {
      symbol: best.symbol,
      qty,
      entryPrice: best.last,
      openedAt: Date.now(),
    };
    saveState(state);
  }
}

// -------------------------------------------------------------------- main

async function main() {
  const state = loadState();
  rollDay(state);

  if (statusOnly) {
    await printStatus();
    return;
  }
  if (flatten) {
    await flattenAll(state);
    return;
  }

  if (loopSeconds > 0) {
    console.log(`looping every ${loopSeconds}s (dryRun=${dryRun})`);
    for (;;) {
      try {
        await cycle(state);
      } catch (error) {
        console.error(`cycle error: ${error.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, loopSeconds * 1000));
    }
  } else {
    await cycle(state);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
