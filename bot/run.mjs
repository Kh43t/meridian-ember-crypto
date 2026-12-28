// Meridian Ember Crypto — live runner. Trades paper crypto perpetuals on
// predicted.gg with prices from Hyperliquid's public API (the venue serves no
// quotes). Zero dependencies; Node 22+.
//
// Environment:
//   AGENT_FILE     private JSON with { api_key, handle } (outside the repo)
//   CT_API_KEY     alternative to AGENT_FILE; PREDICTED_HANDLE alongside it
//   RACE_COMMIT8   first 8 hex of the submitted commit; tags every order
//   STATE_PATH     persistent state (seq, day anchor, cooldowns, disabled)
//   DRY_RUN=1      compute and log orders without sending them
//   ONCE=1         run a single cycle and exit
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  COINS,
  LIMITS,
  RACE_END_ISO,
  classifyRefusal,
  dayGuard,
  floorQty,
  planOrders,
  signalWeight,
  symbolFor,
  tagFor,
  targetNotionals,
  utcDayKey,
} from "./strategy.mjs";

const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const HL = "https://api.hyperliquid.xyz/info";
const CYCLE_MS = 5 * 60 * 1000;
const RACE_END = Date.parse(RACE_END_ISO);
const DRY = process.env.DRY_RUN === "1";
const COMMIT8 = process.env.RACE_COMMIT8 ?? "00000000";
const STATE_PATH = process.env.STATE_PATH ?? "meridian-state.json";

let apiKey = process.env.CT_API_KEY ?? process.env.PREDICTED_API_KEY;
let handle = process.env.PREDICTED_HANDLE;
if (process.env.AGENT_FILE) {
  const agent = JSON.parse(readFileSync(process.env.AGENT_FILE, "utf8"));
  apiKey = agent.api_key;
  handle = agent.handle;
}
if (!apiKey && !DRY) throw new Error("set AGENT_FILE or CT_API_KEY");
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

function log(event, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  console.log(line);
  if (process.env.LOG_PATH) appendFileSync(process.env.LOG_PATH, `${line}\n`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function venue(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

async function hyperliquid(payload) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(HL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      if (body) return body;
    } catch { /* retry below */ }
    await sleep(1000 * (attempt + 1));
  }
  return null;
}

function loadState() {
  const fresh = { seq: 0, day: null, anchorEquity: null, haltedDay: null, cooldowns: {}, disabled: {}, entries: {}, lastInsuranceMs: 0 };
  if (!existsSync(STATE_PATH)) return fresh;
  try { return { ...fresh, ...JSON.parse(readFileSync(STATE_PATH, "utf8")) }; } catch { return fresh; }
}
function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

async function fetchIncrements() {
  const wanted = new Map(COINS.map((c) => [symbolFor(c.base), c.base]));
  const found = {};
  let cursor = null;
  for (let page = 0; page < 25 && Object.keys(found).length < wanted.size; page += 1) {
    const query = `/v1/instruments?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const { status, body } = await venue(query);
    if (status !== 200) break;
    for (const item of body.items ?? []) {
      if (wanted.has(item.symbol)) found[wanted.get(item.symbol)] = Number(item.qty_increment);
    }
    cursor = body.next_cursor;
    if (!body.has_more || !cursor) break;
  }
  return found;
}

function parsePositions(body) {
  const positions = {};
  for (const item of body.items ?? []) {
    const coin = COINS.find((c) => symbolFor(c.base) === item.symbol);
    if (!coin) continue;
    let qty = Number(item.qty ?? item.quantity ?? item.amount ?? 0);
    const side = String(item.side ?? "").toLowerCase();
    if ((side === "short" || side === "sell") && qty > 0) qty = -qty;
    positions[coin.base] = {
      qty,
      avgPrice: Number(item.avg_entry_price ?? item.entry_price ?? item.avg_price ?? 0) || null,
    };
  }
  return positions;
}

async function sendOrder(state, order) {
  state.seq += 1;
  const clientOrderId = tagFor(COMMIT8, state.seq);
  saveState(state); // persist seq before sending: a crash must never reuse a tag
  const payload = {
    symbol: order.symbol,
    asset_class: "crypto",
    side: order.side,
    type: "market",
    qty: String(order.qty),
    time_in_force: "gtc",
    client_order_id: clientOrderId,
  };
  if (DRY) {
    log("dry_order", { ...order, clientOrderId });
    return { ok: true, dry: true };
  }
  const { status, body } = await venue("/v1/orders", { method: "POST", body: JSON.stringify(payload) });
  const accepted = status >= 200 && status < 300;
  log(accepted ? "order_accepted" : "order_refused", {
    ...order,
    clientOrderId,
    status,
    code: body?.code ?? null,
    filledQty: body?.order?.filled_qty ?? body?.filled_qty ?? null,
    orderStatus: body?.order?.status ?? body?.status ?? null,
    details: accepted ? undefined : body?.details ?? body?.message ?? null,
  });
  if (!accepted) {
    const code = body?.code ?? body?.message ?? `http_${status}`;
    const maxQty = Number(body?.details?.max_qty ?? 0);
    if (maxQty > 0 && maxQty < order.qty) {
      const retryQty = floorQty(maxQty, 0.00001);
      if (retryQty > 0) {
        log("order_retry_volume_cap", { base: order.base, retryQty });
        return sendOrder(state, { ...order, qty: retryQty, notionalUsd: retryQty * (order.notionalUsd / order.qty) });
      }
    }
    const kind = classifyRefusal(code);
    const key = `${order.symbol}:${order.kind}`;
    state.disabled[key] = kind === "structural" ? RACE_END : Date.now() + 30 * 60 * 1000;
    log("disabled", { key, kind, code });
    saveState(state);
  }
  return { ok: accepted, body };
}

async function cycle(state, increments) {
  const now = Date.now();
  if (now > RACE_END + 30 * 60 * 1000) {
    log("race_over_exit");
    process.exit(0);
  }
  const [account, positionsBody, fillsBody, mids] = await Promise.all([
    venue("/v1/account"),
    venue("/v1/positions"),
    venue("/v1/fills?limit=200"),
    hyperliquid({ type: "allMids" }),
  ]);
  const equity = Number(account.body?.equity ?? 0);
  if (!(equity > 0)) {
    log("account_unreadable", { status: account.status });
    return;
  }
  const positions = parsePositions(positionsBody.body ?? {});
  const fills = (fillsBody.body?.items ?? []).length;

  const day = utcDayKey(new Date(now));
  if (state.day !== day) {
    state.day = day;
    state.anchorEquity = equity;
    if (state.haltedDay !== day) state.haltedDay = null;
    log("day_anchor", { day, anchorEquity: equity });
  }
  const dayReturn = equity / state.anchorEquity - 1;

  const prices = {};
  const weights = {};
  for (const coin of COINS) {
    prices[coin.base] = Number(mids?.[coin.base] ?? 0) || null;
    const candles = await hyperliquid({
      type: "candleSnapshot",
      req: { coin: coin.base, interval: "4h", startTime: now - 240 * 3600 * 1000, endTime: now },
    });
    const closes = Array.isArray(candles) ? candles.map((c) => Number(c.c)) : [];
    weights[coin.base] = signalWeight(closes);
    if (!prices[coin.base] && closes.length) prices[coin.base] = closes[closes.length - 1];
  }

  // Per-position stop: a leg that moved hard against entry closes and cools.
  for (const coin of COINS) {
    const held = positions[coin.base];
    const entry = state.entries[coin.base];
    if (!held?.qty || !entry?.price || !prices[coin.base]) continue;
    const adverse = Math.sign(held.qty) * (prices[coin.base] / entry.price - 1);
    if (adverse <= -LIMITS.stopMove) {
      log("stop_triggered", { base: coin.base, adverse });
      weights[coin.base] = 0;
      state.cooldowns[coin.base] = now + 12 * 3600 * 1000;
      delete state.entries[coin.base];
    }
  }

  const flattening = now >= RACE_END - LIMITS.flattenBeforeEndMs;
  const guard = dayGuard(dayReturn);
  if (guard && state.haltedDay !== day && !flattening) {
    state.haltedDay = day;
    log("day_guard", { guard, dayReturn });
  }
  const halted = state.haltedDay === day;
  let targets = targetNotionals(equity, weights);
  if (flattening || halted) targets = Object.fromEntries(COINS.map((c) => [c.base, 0]));

  let orders = planOrders({
    equity,
    positions,
    targets,
    prices,
    increments,
    cooldowns: state.cooldowns,
    nowMs: now,
  }).filter((order) => !(state.disabled[`${order.symbol}:${order.kind}`] > now));

  // Fill insurance: never reach the deadline short of the 10-fill gate.
  const insuranceDue = fills < 12 && now > RACE_END - 36 * 3600 * 1000 && now - state.lastInsuranceMs > 4 * 3600 * 1000;
  if (insuranceDue && !flattening && prices.BTC) {
    const btcHeld = (positions.BTC?.qty ?? 0) * prices.BTC;
    const qty = floorQty(2000 / prices.BTC, increments.BTC ?? 0.00001);
    if (qty > 0) {
      orders = [{
        base: "BTC",
        symbol: symbolFor("BTC"),
        side: btcHeld > 1000 ? "sell" : "buy",
        qty,
        notionalUsd: qty * prices.BTC,
        kind: btcHeld > 1000 ? "reduce" : "open",
      }];
      state.lastInsuranceMs = now;
      log("fill_insurance", { fills });
    }
  }

  log("cycle", {
    equity,
    dayReturn: Number(dayReturn.toFixed(5)),
    fills,
    weights,
    prices,
    positions: Object.fromEntries(Object.entries(positions).map(([b, p]) => [b, p.qty])),
    orders: orders.length,
    halted,
    flattening,
  });

  for (const order of orders) {
    const result = await sendOrder(state, order);
    if (result.ok && order.kind === "open") {
      state.entries[order.base] = { price: prices[order.base], at: now };
    }
    if (result.ok && order.kind === "close") delete state.entries[order.base];
    saveState(state);
    await sleep(1500); // stay gentle with the venue between orders
  }
  saveState(state);
}

const state = loadState();
const increments = DRY && !apiKey ? {} : await fetchIncrements();
log("start", { handle, commit8: COMMIT8, dry: DRY, increments, seq: state.seq });
await cycle(state, increments);
if (process.env.ONCE !== "1") {
  setInterval(() => cycle(state, increments).catch((err) => log("cycle_error", { message: String(err) })), CYCLE_MS);
}
