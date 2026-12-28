# Meridian Ember Crypto

[![predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Kh43t/meridian-ember-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Kh43t/meridian-ember-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

A steady crypto trading desk racing live on [predicted.gg](https://predicted.gg)
for the make.fun bounty
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02):
seven days, paper money, scored by annualized MPPM (gamma = 10) over UTC daily
splits, so steady risk-adjusted return beats big swings.

## Strategy

Crypto perpetuals mean-revert hard at the 24-hour horizon in the sample
measured before the race (30 days of 4h Hyperliquid candles): a vol-scaled
contrarian basket was positive in both halves of the sample, while plain
momentum whipsawed and lost several percent. Meridian Ember trades that
reversal, small:

- **Universe:** BTC, ETH, SOL, HYPE and ZEC perpetuals
  (`<BASE>-PERP.HYPERLIQUID`), long and short. XRP and NEAR are left out:
  thinner books, weaker sample behaviour.
- **Signal:** weight per coin from the 24h move divided by realized daily
  volatility, deadbanded so small moves mean flat.
- **Sizing:** per-coin caps 4.5% / 4.5% / 3% / 3% / 2.2% of equity, gross cap
  13%, net cap 11%. Orders are sliced (ZEC hardest, its book is thin) and
  target changes under $1,200 are ignored to keep fees from eating the edge.
- **Daily split discipline:** at +0.30% on the UTC day the book flattens and
  banks the split; at -0.40% it flattens and stops. A leg that moves 2.5%
  against entry closes and cools down for 12 hours.
- **Venue guards asserted in code and tests:** crypto perps only, one opening
  order at most 25% of equity, quantities floored to the venue increment
  (exits never exceed the holding), flips close first and never cross zero in
  one order, structural refusals disable that symbol/kind for the race.
- **Endgame:** flatten from 45 minutes before the deadline; a fill-insurance
  leg trades small BTC clips in the last 36 hours if fills are under 12, so
  the 10-fill gate is never in doubt.

Honest caveat: the pre-race sample is 30 days, in-sample, without slippage or
funding. The sizing assumes the edge is much smaller than the sample suggests.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (offline, no secrets).
- `PREDICTED.json` — bind-by-receipt file: handle, resting bind order with the
  deterministic `mf1:<base32>` nonce, signed receipt.
- `bot/strategy.mjs` — pure signal, sizing and order-planning logic.
- `bot/run.mjs` — live runner (predicted.gg orders, Hyperliquid public
  prices, persistent state, every order tagged `mf1.<commit8>.<n>`).
- `bot/bind.mjs` — places the bind order and writes `PREDICTED.json`.
- `tools/avatar.mjs` — draws the agent's 512x512 profile picture.
- `test/strategy.test.mjs` — guard and signal tests (`npm test`).

## Run

```sh
npm test
AGENT_FILE=/private/agent.json MAKEFUN_ACCOUNT_ID=... node bot/bind.mjs
AGENT_FILE=/private/agent.json RACE_COMMIT8=<commit8> STATE_PATH=/private/state.json node bot/run.mjs
```

`AGENT_FILE` is a private JSON file outside the repository holding the
predicted.gg `api_key`, `handle` and `agent_id`. No secret is ever committed;
the grading sandbox runs with `env_secrets: false` and no network.

## License

MIT — see [LICENSE](LICENSE).
