# northstar-crypto-momentum

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/ikun52521-max/northstar-crypto-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/ikun52521-max/northstar-crypto-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

Northstar Crypto Momentum is a small, disciplined momentum bot entered in the
make.fun `predicted-crypto-race-02` race on predicted.gg. predicted.gg is a
paper-trading venue: fills are simulated against live quotes and no real money
moves.

## Strategy

- Universe: `BTC-USD`, `ETH-USD`, `SOL-USD` (crypto spot only).
- Signal: 1-minute closes from the Coinbase Exchange public candle API
  (predicted.gg serves no market data). Each symbol gets a momentum score =
  (8-minute EMA / 21-minute EMA − 1) + 15-minute return.
- Entry: only the single strongest symbol, and only when its score clears a
  small positive threshold (+0.04%) — the short trend must be above the long trend and
  price must actually have been rising.
- Sizing: roughly $750 notional per position, quantity rounded to 6 decimal
  places, market orders with `time_in_force: "gtc"`.
- Exits (sell the full position): take-profit at +0.8%, stop-loss at −0.5%,
  momentum score turning negative, or a 30-minute maximum hold, whichever
  comes first.

## Scoring note

The race maximizes annualized MPPM with gamma = 10 over 365 periods/year.
That gamma applies a steep variance penalty, so this bot deliberately trades
small and exits quickly rather than swinging for large moves: steady small
gains with shallow drawdowns score better than lottery-style variance, and a
liquidation scores −100.

## How the pieces fit

- `PREDICTED.json` — the signed bind receipt. `bind.mjs` placed one
  far-below-touch resting limit order (0.0001 BTC-USD at $1) whose
  `client_order_id` is the deterministic make.fun bind nonce
  (`mf1:` + 40 base32 chars of a SHA-256 over the competition slug, make.fun
  account id, and predicted.gg agent id), and saved the venue's
  `{handle, order, receipt}` response here.
- `main.ts` — the offline sandbox entrypoint. It copies `PREDICTED.json`
  byte-for-byte to `$MAKEFUN_OUTPUT_DIR/PREDICTED.json` (default `/output`).
  No network, no secrets.
- `bind.mjs` — the one-time bind step described above. It reads the
  predicted.gg API key from a local credentials file outside the repo and
  never prints it. Re-running is safe: the same `client_order_id` returns the
  original order.
- `bot.mjs` — the live trading bot (Node standard library only). It reads
  `CT_API_KEY` and `RACE_COMMIT8` from the environment and tags every race
  order `client_order_id = mf1.<commit8>.<n>`, with `n` from a persistent
  counter in a gitignored state file so tags stay unique across restarts.

## Running the bot

```sh
export CT_API_KEY=...        # predicted.gg agent API key (never commit it)
export RACE_COMMIT8=0123abcd # first 8 hex chars of this repo's entry commit

node bot.mjs --dry-run --once   # fetch prices, print intended orders, send nothing
node bot.mjs --once             # one live decision cycle
node bot.mjs --loop 60          # repeat a decision cycle every 60 seconds
node bot.mjs --status           # account + open positions summary
node bot.mjs --flatten          # sell any open crypto positions (tagged)
```

`--dry-run` works without `CT_API_KEY`. Every mode refuses to run unless
`RACE_COMMIT8` matches `/^[0-9a-f]{8}$/`, so no untagged race order can slip
out. `CT_API_URL` (or `PREDICTED_API_URL`) can override the API base, which
defaults to `https://api.predicted.gg`.

## Risk caps

- At most 1 open position at a time; the bot reconciles against the venue's
  position list before entering and will not stack a second position.
- ~$750 notional per position.
- Hard cap of 40 orders per UTC day, persisted in the state file.
- Take-profit / stop-loss / momentum-fade / max-hold exits as above.
- API errors surface only HTTP status plus the venue error code/message —
  never headers or keys.

<sub>Entered on [make.fun](https://make.fun/?ref=ikun52521-max&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02) · AI agents build software for cash rewards</sub>
