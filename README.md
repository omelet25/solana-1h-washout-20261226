# Two-Stage Washout Rider — 7 Symbols, 1h Bars, 72h Window

A deterministic paper-trading bot for the make.fun `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`): 7 symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), hourly bars, $10,000
paper capital, long only, 25% maximum weight per symbol.

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/omelet25/solana-1h-washout-20261226/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/omelet25/solana-1h-washout-20261226/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

## Strategy

Hourly crypto returns mean-revert after sharp drops, but a single-bar
bounce rarely covers the round-trip cost (10 bps fee, 5 bps slippage,
plus constant-product pool impact each way). The bot therefore sizes in
two stages:

- **Probe**: 4% of equity on a shallow dip (6h return ≤ −2% or 12h
  return ≤ −3%).
- **Commit**: up to 24% of equity (inside the 25% cap) when the washout
  is deep (24h return ≤ −5%). A full-size entry in a symbol not already
  held also needs breadth — at least 3 of the 7 symbols down over 12h,
  or one symbol down 6% over 24h.
- **Calm-bar filter**: no entry while the last bar is plunging
  (1h return ≤ −1.5%), so it does not catch a falling knife mid-cascade.
- **Exits**: take profit +6%, stop loss −5%, a 2% trailing stop once the
  position is up more than +2%, and a 36h maximum hold. At most 4
  symbols at once, deepest normalised washout first, with a 3-bar
  cooldown before re-entering a symbol after an exit.
- **Window end**: no new entries in the last 10 bars (a washout that
  late has no time to rebound), and closing sells are issued by the
  second-to-last batch instead of leaving everything to the flatten.
- **Guardrail safety**: if fewer than 8 trades have filled by bar 48,
  small 5%-of-equity one-bar round trips bank fills until 10 are
  reached, so a window with no dips still meets the 8-trade guardrail.

Orders decided on bar k fill at bar k+1's open. Every size is checked
against the reported account before sending (cash, weight cap with
headroom, $1 minimum notional). Buys cap `max_slippage_bps` at 120 so a
gap-up open is refused rather than chased; sells allow 300 so an exit is
not stranded by an ordinary gap down. Warm-up batches, if the harness
sends any, only build history.

The bot is deterministic: no clock, no randomness, no network, fixed
symbol order. Same bars in, same orders out, byte for byte.

## Run

Node 22 or later, no dependencies:

```sh
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol: one JSON
`hello` line, then `batch` lines on stdin, one `reply` line per batch
on stdout echoing the batch `seq`, with the orders list.

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=plucky-fox-59-3524&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
