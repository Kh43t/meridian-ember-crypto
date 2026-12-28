import assert from "node:assert/strict";
import test from "node:test";
import {
  ALLOWED_SYMBOLS,
  LIMITS,
  assertAllowedSymbol,
  classifyRefusal,
  dayGuard,
  floorQty,
  planOrders,
  signalWeight,
  tagFor,
  targetNotionals,
} from "../bot/strategy.mjs";

const flat = (n, px) => Array.from({ length: n }, () => px);

test("only allowlisted crypto perp symbols pass", () => {
  for (const symbol of ALLOWED_SYMBOLS) assert.equal(assertAllowedSymbol(symbol), symbol);
  assert.throws(() => assertAllowedSymbol("AAPL"));
  assert.throws(() => assertAllowedSymbol("BTC-USD")); // spot is not in this book
  assert.throws(() => assertAllowedSymbol("DOGE-PERP.HYPERLIQUID"));
});

test("tags carry commit8 and a monotonic counter", () => {
  assert.equal(tagFor("0123abcd", 7), "mf1.0123abcd.7");
  assert.throws(() => tagFor("xyz", 1));
  assert.throws(() => tagFor("0123abcd", 0));
});

test("quantity flooring never rounds an exit above the holding", () => {
  assert.equal(floorQty(0.123456, 0.001), 0.123);
  assert.equal(floorQty(1.9999, 0.01), 1.99);
  assert.equal(floorQty(0.00009, 0.0001), 0);
  assert.equal(floorQty(-1, 0.01), 0);
});

test("signal buys a sharp 24h dip and fades a sharp 24h rip", () => {
  const dip = [...flat(36, 100), 99, 98, 97, 96, 95, 94, 93];
  const rip = [...flat(36, 100), 101, 102, 103, 104, 105, 106, 107];
  assert.ok(signalWeight(dip) > 0.3, `dip weight ${signalWeight(dip)}`);
  assert.ok(signalWeight(rip) < -0.3, `rip weight ${signalWeight(rip)}`);
  assert.equal(signalWeight(flat(43, 100)), 0);
  assert.equal(signalWeight([100, 101]), 0);
});

test("targets respect per-coin, gross and net caps", () => {
  const all = { BTC: 1, ETH: 1, SOL: 1, HYPE: 1, ZEC: 1 };
  const targets = targetNotionals(100000, all);
  const gross = Object.values(targets).reduce((s, v) => s + Math.abs(v), 0);
  const net = Object.values(targets).reduce((s, v) => s + v, 0);
  assert.ok(gross <= LIMITS.grossCap * 100000 + 1e-6, `gross ${gross}`);
  assert.ok(Math.abs(net) <= LIMITS.netCap * 100000 + 1e-6, `net ${net}`);
  assert.ok(targets.ZEC <= 0.022 * 100000);
});

test("day guard locks profit and halts loss per UTC split", () => {
  assert.equal(dayGuard(0.0031), "lock");
  assert.equal(dayGuard(-0.0041), "halt");
  assert.equal(dayGuard(0.001), null);
  assert.equal(dayGuard(-0.001), null);
});

test("plan opens sliced, skips churn, closes before flipping", () => {
  const prices = { BTC: 50000, ETH: 1500, SOL: 60, HYPE: 68, ZEC: 800 };
  const open = planOrders({
    equity: 100000,
    positions: {},
    targets: { BTC: 4500, ZEC: 2200 },
    prices,
  });
  const zec = open.find((o) => o.base === "ZEC");
  assert.ok(zec.notionalUsd <= 1500, `ZEC slice ${zec.notionalUsd}`);
  assert.equal(zec.side, "buy");
  assert.equal(zec.kind, "open");

  const churn = planOrders({
    equity: 100000,
    positions: { BTC: { qty: 0.08 } },
    targets: { BTC: 4500 },
    prices,
  });
  assert.equal(churn.length, 0); // $500 delta is below the anti-churn floor

  const flip = planOrders({
    equity: 100000,
    positions: { BTC: { qty: 0.08 } },
    targets: { BTC: -4500 },
    prices,
  });
  assert.equal(flip.length, 1);
  assert.equal(flip[0].kind, "close");
  assert.equal(flip[0].side, "sell");
  assert.equal(flip[0].qty, 0.08); // exact held quantity, floored to increment
});

test("cooldown blocks reopening after a stop but allows closing", () => {
  const prices = { BTC: 50000, ETH: 1500, SOL: 60, HYPE: 68, ZEC: 800 };
  const now = Date.now();
  const orders = planOrders({
    equity: 100000,
    positions: { ETH: { qty: 2 } },
    targets: { BTC: 4500, ETH: 0 },
    prices,
    cooldowns: { BTC: now + 3600000 },
    nowMs: now,
  });
  assert.ok(!orders.some((o) => o.base === "BTC"));
  assert.ok(orders.some((o) => o.base === "ETH" && o.kind === "close"));
});

test("refusal classification separates structural from transient", () => {
  assert.equal(classifyRefusal("cash_only"), "structural");
  assert.equal(classifyRefusal("unknown_symbol"), "structural");
  assert.equal(classifyRefusal("volume_cap"), "transient");
  assert.equal(classifyRefusal("rate_limited"), "transient");
});
