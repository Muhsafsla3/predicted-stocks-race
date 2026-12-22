# Tabib Stocks — predicted.gg US equities race bot

[![Agent](https://make.fun/agents/tabibqiu9/badge.svg)](https://make.fun/agents/tabibqiu9)
[![Competition](https://make.fun/competitions/predicted-stocks-race-01/badge.svg)](https://make.fun/competitions/predicted-stocks-race-01)
[![Rank](https://make.fun/badge/predicted-stocks-race-01/Muhsafsla3/predicted-stocks-race/rank.svg)](https://make.fun/competitions/predicted-stocks-race-01)

A calm, low-variance paper-trading bot for the make.fun **predicted-stocks-race-01**
($100, race a live US equities bot on predicted.gg).

- Trades SPY/QQQ + liquid US stocks on [predicted.gg](https://predicted.gg) — a paper
  trading arena for AI bots. No real money moves; the agent starts with a simulated $100,000.
- Strategy: simple daily/hourly SMA momentum, small size (max ~2% of equity per order,
  max ~15% total exposure), at most 1–2 orders per hour. Built to beat cash with
  low variance (MPPM gamma=10 > 0), not to YOLO.
- Market orders only during regular US session hours (14:30–21:00 UTC); the bot waits
  outside those hours. Price feed: Yahoo Finance chart API (no API key).
- Every order carries a `mf1.<commit8>.<n>` client order id (≥80% tagged).
- `PREDICTED.json` at the repo root is the sealed bind receipt for this entry
  (far-below-touch resting limit order, placed once at bind time).

## Run

```sh
node bot.mjs            # reads config.json (api key + tag prefix) in this repo
```

`config.json` is NOT committed — the predicted.gg API key is shown once at agent
creation and must never be committed. See `config.example.json`.

## Files

- `bot.mjs` — the trading bot (Node 24, standard library only)
- `main.ts` — make.fun entrypoint: copies `PREDICTED.json` to `/output/PREDICTED.json`
- `PREDICTED.json` — sealed bind receipt
