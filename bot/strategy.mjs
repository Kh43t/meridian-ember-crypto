// Meridian Ember Crypto — pure strategy logic, no I/O, zero dependencies.
//
// Idea: crypto perpetuals mean-revert hard at the 24h horizon in the sample we
// measured (30 days of 4h Hyperliquid candles before the race): a vol-scaled
// contrarian basket was positive in both halves of the sample while plain
// momentum whipsawed. The race is scored by MPPM(gamma=10) over UTC daily
// splits, which punishes variance, so the book stays small (gross cap 13% of
// equity), banks a good UTC day early, and stops a bad one early.
//
// Every guard the venue imposes is asserted here before an order can exist:
// crypto perps only, one opening order at most 25% of equity, per-coin caps,
// quantity floored to the venue increment, flips close first, and every race
// order tagged mf1.<commit8>.<n>.

export const RACE_START_ISO = "2026-12-28T21:54:00Z";
export const RACE_END_ISO = "2027-01-04T21:54:00Z";

// Per-coin notional caps as a fraction of equity. ZEC is capped hardest: its
// book is thin and the venue volume cap bites there first.
export const COINS = [
  { base: "BTC", cap: 0.045, sliceUsd: 6000, fallbackIncrement: 0.00001 },
  { base: "ETH", cap: 0.045, sliceUsd: 6000, fallbackIncrement: 0.0001 },
  { base: "SOL", cap: 0.03, sliceUsd: 4000, fallbackIncrement: 0.01 },
  { base: "HYPE", cap: 0.03, sliceUsd: 4000, fallbackIncrement: 0.01 },
  { base: "ZEC", cap: 0.022, sliceUsd: 1500, fallbackIncrement: 0.01 },
];

export const LIMITS = {
  grossCap: 0.13, // sum |notional| / equity
  netCap: 0.11, // |sum notional| / equity
  venueOrderCap: 0.25, // venue rule: one opening order <= 25% of equity
  minDeltaUsd: 1200, // anti-churn: ignore target changes smaller than this
  deadband: 0.3, // |weight| below this means flat
  signalScale: 1.1, // vol-scaled 24h reversal score that maps to full weight
  dayLock: 0.003, // bank the UTC split at +0.30%
  dayHalt: -0.004, // stop the UTC split at -0.40%
  stopMove: 0.025, // close a position that moved 2.5% against entry
  flattenBeforeEndMs: 45 * 60 * 1000,
};

export function symbolFor(base) {
  return `${base}-PERP.HYPERLIQUID`;
}

export const ALLOWED_SYMBOLS = new Set(COINS.map((c) => symbolFor(c.base)));

export function assertAllowedSymbol(symbol) {
  if (!ALLOWED_SYMBOLS.has(symbol)) {
    throw new Error(`refusing non-allowlisted symbol ${symbol}`);
  }
  return symbol;
}

export function tagFor(commit8, seq) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error(`bad commit8 ${commit8}`);
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`bad seq ${seq}`);
  return `mf1.${commit8}.${seq}`;
}

// Floor a quantity to the venue increment. Flooring (never rounding up) keeps
// an exit order inside the quantity actually held, which matters for the
// fractional remainder the venue would otherwise refuse to close.
export function floorQty(qty, increment) {
  if (!(qty > 0) || !(increment > 0)) return 0;
  const steps = Math.floor(qty / increment + 1e-9);
  const floored = steps * increment;
  return Number(floored.toFixed(10));
}

function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i] > 0 && closes[i - 1] > 0) out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

// Weight in [-1, 1] from 4h closes (oldest first). Needs at least 8 bars so
// the 24h move (6 bars) and a volatility estimate both exist.
export function signalWeight(closes) {
  if (!Array.isArray(closes) || closes.length < 8) return 0;
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 7];
  if (!(last > 0) || !(dayAgo > 0)) return 0;
  const reversal = -(last / dayAgo - 1); // buy the 24h dip, fade the 24h rip
  const rets = logReturns(closes.slice(-43));
  if (rets.length < 6) return 0;
  const variance = rets.reduce((sum, r) => sum + r * r, 0) / rets.length;
  const dailyVol = Math.sqrt(variance) * Math.sqrt(6); // 4h bars -> daily
  const score = reversal / Math.max(dailyVol, 0.005);
  const weight = Math.max(-1, Math.min(1, score / LIMITS.signalScale));
  return Math.abs(weight) < LIMITS.deadband ? 0 : weight;
}

// Target signed notional per base coin, after per-coin, gross and net caps.
export function targetNotionals(equity, weights) {
  const targets = {};
  for (const coin of COINS) {
    const w = weights[coin.base] ?? 0;
    targets[coin.base] = Math.max(-1, Math.min(1, w)) * coin.cap * equity;
  }
  const gross = Object.values(targets).reduce((s, v) => s + Math.abs(v), 0);
  if (gross > LIMITS.grossCap * equity && gross > 0) {
    const scale = (LIMITS.grossCap * equity) / gross;
    for (const base of Object.keys(targets)) targets[base] *= scale;
  }
  const net = Object.values(targets).reduce((s, v) => s + v, 0);
  if (Math.abs(net) > LIMITS.netCap * equity) {
    // Trim the largest same-sign legs until the net cap holds.
    let excess = Math.abs(net) - LIMITS.netCap * equity;
    const sign = Math.sign(net);
    const legs = Object.keys(targets)
      .filter((b) => Math.sign(targets[b]) === sign)
      .sort((a, b) => Math.abs(targets[b]) - Math.abs(targets[a]));
    for (const base of legs) {
      if (excess <= 0) break;
      const cut = Math.min(Math.abs(targets[base]), excess);
      targets[base] -= sign * cut;
      excess -= cut;
    }
  }
  return targets;
}

// "lock" banks a good UTC split, "halt" stops a bad one, null keeps trading.
export function dayGuard(dayReturn) {
  if (dayReturn >= LIMITS.dayLock) return "lock";
  if (dayReturn <= LIMITS.dayHalt) return "halt";
  return null;
}

export function utcDayKey(date) {
  return date.toISOString().slice(0, 10);
}

// Plan market orders moving current signed notionals toward targets.
// positions: { BTC: { qty: signedQty, price } } — qty sign carries direction.
// Returns [{ base, symbol, side, qty, notionalUsd, kind }] with kind one of
// "open" | "add" | "reduce" | "close". A flip closes fully this cycle and
// opens next cycle, so no order ever crosses zero.
export function planOrders({ equity, positions, targets, prices, increments = {}, cooldowns = {}, nowMs = Date.now() }) {
  const orders = [];
  for (const coin of COINS) {
    const base = coin.base;
    const price = prices[base];
    if (!(price > 0)) continue;
    const held = positions[base]?.qty ?? 0;
    const heldNotional = held * price;
    let target = targets[base] ?? 0;
    if (cooldowns[base] && cooldowns[base] > nowMs && Math.sign(target) !== Math.sign(heldNotional)) {
      target = 0; // cooling down after a stop: may close, may not reopen/flip
    }
    const flipping = heldNotional !== 0 && target !== 0 && Math.sign(target) !== Math.sign(heldNotional);
    const desired = flipping ? 0 : target;
    const delta = desired - heldNotional;
    const closing = desired === 0 && heldNotional !== 0;
    if (!closing && Math.abs(delta) < LIMITS.minDeltaUsd) continue;
    if (closing && Math.abs(heldNotional) < 50) continue; // dust: leave it
    let orderUsd = Math.abs(delta);
    if (!closing) orderUsd = Math.min(orderUsd, coin.sliceUsd);
    const increment = increments[base] ?? coin.fallbackIncrement;
    let qty = floorQty(orderUsd / price, increment);
    if (closing) qty = floorQty(Math.abs(held), increment);
    if (qty <= 0) continue;
    const side = delta > 0 ? "buy" : "sell";
    const kind = closing ? "close" : heldNotional === 0 ? "open" : Math.abs(desired) > Math.abs(heldNotional) ? "add" : "reduce";
    const notionalUsd = qty * price;
    if ((kind === "open" || kind === "add") && notionalUsd > LIMITS.venueOrderCap * equity) {
      throw new Error(`opening order ${base} ${notionalUsd} exceeds 25% of equity ${equity}`);
    }
    orders.push({ base, symbol: assertAllowedSymbol(symbolFor(base)), side, qty, notionalUsd, kind });
  }
  return orders;
}

// Refusals that will never succeed on retry for this symbol/kind, versus
// transient ones worth a temporary disable.
const STRUCTURAL = ["cash_only", "not_shortable", "close_only", "unknown_symbol", "not_tradable", "asset_class"];
export function classifyRefusal(code) {
  const text = String(code ?? "").toLowerCase();
  return STRUCTURAL.some((marker) => text.includes(marker)) ? "structural" : "transient";
}
