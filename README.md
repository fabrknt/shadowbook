# shadowbook

A prop AMM for [Elysium](https://elysium.kinetiq.xyz) (Kinetiq's Hyperliquid L2), built as a Uniswap v4 hook.

The hook quotes one pool from an off-chain price instead of a curve: a keeper pushes a mid and a
distance for each side, and every swap is filled whole from the hook's own inventory at that bid
or ask. Either side can be closed, so the hook can only buy HYPE while it trades at a discount. Because it is an ordinary v4 pool, the aggregators and solvers already routing on Elysium
reach it without a new integration. The keeper ([`keeper/`](keeper)) hedges fills on HyperCore.

A second hook, [`DirectionalFee`](#directionalfee-a-second-hook), is for an ordinary liquidity
pool: it charges a swap more when it moves the pool price toward a reference price the keeper
pushes (HyperCore's price at Elysium's own offset), since those are the swaps that take stale
quotes from LPs.

Status: early and unaudited; not yet deployed. Shadowbook has 28 Foundry tests and DirectionalFee
21; the keepers have 78 Node tests (including end-to-end runs on anvil). All went through rounds
of adversarial review (Codex) until approved. The quoting keeper quotes and hedges in paper mode
on anvil and observes Elysium mainnet in dry mode; it has not placed a real HyperCore order. The
reference keeper has run in dry mode against Elysium mainnet. Whoever deploys the hooks runs the
keepers with their own keys, read only from the environment; the repository holds none except
anvil's public test keys. Not affiliated with Elysium, Kinetiq, Uniswap or Hyperliquid.

## Why

Measured on Elysium mainnet, 2026-11-10 UTC (scripts in `measure/`):

- HYPE/USDC traded about $12M across v3/v4/DLMM pools.
- Pools charging 25–30 bp still filled over $3M of it, mostly small orders arriving through
  aggregators and solvers (KyberSwap, 0x, OKX DEX, Relay and others). A new v4 pool was
  reached by ERC-4337 and Relay flow within a minute of initialization, and by KyberSwap and a
  solver within the hour.
- The two busiest zero-fee pools are ordinary concentrated-liquidity pools (about $22–34 of
  depth per bp), not oracle-quoted ones.
- **Elysium's HYPE price is not tied to HyperCore's.** Across all Elysium venues it sat tens to
  hundreds of bp away from the HyperCore HYPE mid for hours (on 2026-11-10, hourly medians from
  +111 bp to −302 bp; mostly below). The HyperCore perp and spot agreed within about 6 bp.

Three days (minutes with both buys and sells on v3/v4 pools; local price = midpoint of median
buy and sell; `measure/gap.py`):

| UTC day | median gap | minutes below −50 bp | longest stretch below −50 bp | USD to close (median episode) |
| --- | --- | --- | --- | --- |
| 2026-11-09 (launch) | +7 bp | 29% | 109 min | $1.7K |
| 2026-11-10 | −42 bp | 43% | 185 min | $44K |
| 2026-11-11 | −152 bp | 100% | 335 min | $130K |

The 2026-11-11 gap matches HyperCore's own hourly spot candles (−44 to −222 bp). The gap widened
each day: HYPE comes in, is sold on Elysium, and does not leave.

The same measure, taken per minute from swap logs and HyperCore 1-minute candles
(`measure/gap_hourly.py`; run it to regenerate the data locally, see
[`measure/README.md`](measure/README.md) section 6), writes a table per UTC day. It agrees with the table above on 2026-11-11 (median −152 bp, p10 −271, p90
−92) and covers more minutes (1,418 vs 767), so the whole day reads as one stretch below −50 bp.
2026-11-12: median −99 bp, 93% of minutes below −50 bp.

The gap follows from the bridges. Entering Elysium is fast (canonical deposits in about a
minute; a Relay quote gave 0.6% more HYPE out than in). Leaving is slow or expensive: the
canonical withdrawal waits about 5.5 days, and Relay quoted about 1.7% (USDC) and 3.1% (HYPE)
for a fast exit, with a size cap below 1,000 HYPE. So HYPE on Elysium can trade below
HyperCore by up to roughly the exit cost without anyone closing the gap.

This changes the design: a quote at the HyperCore mid would be the arbitrage exit for cheap
Elysium HYPE and fill one way until inventory runs out. The quote has to follow Elysium's own
price, and the inventory has to come back through the slow canonical bridge while hedged on
HyperCore (see Next).

### Would carrying it out pay?

`measure/carry.py` replays the keeper's bid against every Elysium transaction that sold HYPE on
net for $5 or more (aggregator splits across pools netted per transaction), 2026-11-09 13:00 to 2026-11-13
01:00 UTC. The hook takes a sell when its bid beats what the seller got from the pools. Each fill
is shorted on the HyperCore perp at the worse of two minutes' prices, carried through the bridge,
sold on HyperCore spot (7 bp fee), and the short closed; opening and closing the short each pay
10 bp slippage and the 4.5 bp taker fee, and the short earns the recorded hourly funding meanwhile. With unlimited cash and a 5.5-day bridge:

| UTC day of entry | bought | share of net selling | P&L / bought |
| --- | --- | --- | --- |
| 2026-11-09 (from 13:00) | $0.36M | 14% | 55 bp |
| 2026-11-10 | $2.07M | 39% | 61 bp |
| 2026-11-11 | $2.69M | 67% | 140 bp |
| 2026-11-12 | $1.66M | 64% | 83 bp |

At the 2026-11-10 to 11-12 average, that is about $21.4K of P&L a day with a 5.5-day bridge.
This is an upper bound: the hook buying would lift Elysium's price and shrink the gap, which the replay does not
model; perp margin is not counted; and with a 5.5-day bridge every exit falls after the data ends,
so the spot/perp basis (median +2.5 bp) and funding (mean +0.09 bp an hour, paid to the short) at
exit are filled in from the recorded days. The entry price is fixed by the hedge either way.

The first three days after launch: treat these as a first look, not a forecast.
How to reproduce the numbers is in [`measure/README.md`](measure/README.md).

## How it works

`src/Shadowbook.sol`

- Hook flags: `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `beforeSwapReturnDelta`.
- One pool per hook, initialized by the owner. Outside liquidity is refused.
- `setQuote(mid, bidBps, askBps, asOf, seq)` (quoter only). Either distance can be `CLOSED`
  (65535), which stops that side: swaps against it revert `SideClosed`. Price is token1 raw units
  per token0 raw unit, times `1e36`.
- A quote ages from `asOf`, the chain time when the quoter observed its prices, and stops swaps
  once older than `maxAge` seconds. A `setQuote` that lands late with prices already older than
  `maxAge` reverts, and `seq` must exceed the live quote's, so a delayed quote can never revive an
  old price or overwrite a newer one.
- The owner sets a price band `[minMid, maxMid]`. The quoter cannot post a mid outside it, and
  swaps against a live mid outside it revert. The notional cap values fills at the quoted price,
  so the band is what bounds a bad or compromised quoter.
- Bid = mid × (1 − bidBps), ask = mid × (1 + askBps), so bid ≤ mid ≤ ask always. Rounding always
  favours the hook.
- Notional (token1) is capped per rolling window with `ExposureBudget.Rolling` from
  [hl-price-guard](https://github.com/fabrknt/hl-price-guard).
- Swap input arrives as ERC-6909 claims in the PoolManager; output burns claims first, then pays
  from real balances. `redeem` turns claims back into tokens.

## Roles and trust

| Role | Can | Cannot |
| --- | --- | --- |
| owner | initialize the one pool, set the band, `maxAge`, cap and window, pause, change quoter or owner, `withdraw` real balances, `redeem` claims | — (the owner holds the inventory and is fully trusted) |
| quoter | `setQuote(mid, bidBps, askBps, asOf, seq)` | post a mid outside the band, a bid 100% or more below mid, prices older than `maxAge`, or a `seq` not above the live one |
| anyone | swap against the pool through the PoolManager | add liquidity, initialize another pool on the hook, call `unlockCallback` |

What bounds a bad quote:

- **Band.** A wrong but in-band mid can sell inventory at no worse than `minMid` (token0 out) or
  `maxMid` (token1 out). Set the band around the expected price range, not wider.
- **Staleness.** If the quoter stops, swaps stop after `maxAge` seconds. Elysium timestamps are
  whole seconds, so `maxAge = 2` allows a quote to be used for up to about 2–3 s.
- **Cap.** Token1 notional per rolling window. It values fills at the quoted price, so it limits
  volume, not loss from a wrong price; the band does that.

Swaps fill entirely in `beforeSwap`, so the PoolManager's concentrated-liquidity step gets zero
and the swapper's `sqrtPriceLimitX96` has no effect. Callers must protect themselves with a
minimum output (exact input) or maximum input (exact output), as aggregators already do.

## DirectionalFee: a second hook

`src/DirectionalFee.sol`, for an ordinary concentrated-liquidity pool. It is meant for a pool whose
main LP is the hook's owner; the hook does not enforce that.

- Hook flags: `beforeInitialize`, `beforeSwap`. One pool, initialized by the owner, which must
  use the dynamic-fee flag. Anyone can add liquidity; the hook only sets the fee.
- The keeper pushes a reference `setRef(sqrtPriceX96, asOf, seq)` with the same ordering rules
  as `setQuote`.
- A swap whose direction moves the pool price toward the reference pays
  max(`towardFloor`, `slope` × distance), at most `maxFee`. The other direction, and every swap
  while the reference is missing or older than `maxAge`, pays `baseFee`. Swaps are never refused.
- Direction and distance come from the price before the swap, and one fee applies to the whole
  swap: a swap large enough to cross the reference pays the toward fee on all of it. The fee never
  depends on size, so `getFee(key)` quotes it exactly (LP fee; a v4 protocol fee adds on top).
- The rule itself is `src/DirectionalFeeLib.sol`, a library with no v4 dependency and no fixed
  units, for markets that are not v4 pools: `fee(refUsable, toward, distance, baseFee, towardFloor,
  slope, slopeUnit, maxFee)`. It rounds up, caps instead of overflowing, and reverts on bounds out
  of order. The hook calls it with bp and `slopeUnit = 1`; with probabilities in wad, pass
  `slopeUnit = 1e18`.
- Distance is computed from sqrt prices in 1e-8 units, rounded up and capped, so no price or
  parameter can make `beforeSwap` revert.
- The owner is trusted with every parameter (`baseFee` ≤ `towardFloor` ≤ `maxFee` ≤ 5%).
  Given those, a wrong or compromised keeper cannot make the pool worse for LPs than a plain pool
  at `baseFee`: a bad reference only moves swaps between `baseFee` and a higher fee.
- Defaults in the demo: 30 bp base and floor, 1× the distance, at most 300 bp.

Why: on Elysium v3/v4 HYPE/USDC (2026-11-09 to 11, `measure/flowfee.py`), a trade that moved its pool
toward E lost the LPs money before fees at five minutes, and one that moved it away made them
money. E is the HyperCore mid times Elysium's median offset from it over the previous 30 minutes.
Elysium had no fee hook that does this: of its v4 HYPE/USDC pools, the two dynamic-fee pools with
trades charged a fixed 5 bp and 30 bp both ways. Uniswap Labs' VolatilePair charges by the pool's
own recent moves, and StablePair by a fixed peg; neither uses an outside price.

`measure/poolsim.py` replays the recorded v3/v4 trades (within 5% of E) against one new pool with its own price and a
fixed depth: each trade fills there until the pool's marginal all-in price (its price after the
fill, with fee) reaches the average price that trader got elsewhere, or the trader's gross cash
runs out. LP P&L is marked five minutes later. Same depth, no arbitrage, $3.4M a day of flow:

| depth | mark | fixed 30 bp | DirectionalFee | flow it filled (fixed → directional) |
| --- | --- | --- | --- | --- |
| $200/bp | E | $3,647/day | $4,590/day | $1.27M → $0.81M a day |
| $800/bp | E | $3,658/day | $4,814/day | $1.43M → $1.20M a day |
| $200/bp | HyperCore's move only | $5,158/day | $6,437/day | $1.27M → $0.81M a day |
| $800/bp | HyperCore's move only | $6,572/day | $8,205/day | $1.43M → $1.20M a day |

The pool fills less flow (swaps toward E go elsewhere) and makes more. It came out ahead in all 24
settings tried (with arbitrage against the other pools' recent price as a sensitivity, and with
toward trades split into 20 pieces as their fee falls): in the model, the pool fills less but
does not go stale and starve. Upper-bound caveats: every trade is assumed to see this pool, the other pools'
prices stay as recorded when part of a trade moves here, the depth is linear rather than
concentrated, and the three days had an unusually large Elysium–HyperCore gap.

Reference keeper (`keeper/bin/ref.mjs`, `shadowbook-ref`): samples Elysium's depth-weighted pool
price over the HyperCore spot mid every second and pushes E = HyperCore mid × the 30-minute
median of that ratio when it moves 2 bp or nears `maxAge`. Details in
[`keeper/README.md`](keeper/README.md). In one 7-minute dry run on Elysium mainnet (2026-11-13,
09:32 to 09:39 UTC) its E stayed within 10 bp of the pools while Elysium sat about 97 bp under
HyperCore.

Constructor: `(poolManager, owner, keeper, baseFee, towardFloor, slope, maxFee, maxAge)`, fees in
hundredths of a bp (3000 = 30 bp; `slope` 100 = 1× the distance). The address must carry exactly
`BEFORE_INITIALIZE` and `BEFORE_SWAP`. The pool's fee field must be the dynamic-fee flag
(`0x800000`).

## Deploy

Constructor: `(poolManager, owner, quoter, minMid, maxMid, maxAge, cap, window)`.

- The hook's address must carry exactly the flags `BEFORE_INITIALIZE`, `BEFORE_ADD_LIQUIDITY`,
  `BEFORE_SWAP` and `BEFORE_SWAP_RETURNS_DELTA` (mine a CREATE2 salt, e.g. with
  `lib/v4-periphery/test/shared/HookMiner.sol`). The constructor checks this.
- `window` must be a multiple of 6 seconds (hl-price-guard `ExposureBudget.SLICES`); a bad
  window, a zero owner or quoter, a PoolManager without code, or a bad band reverts at deploy.
- The owner then initializes the pool (fee 0: the curve never runs, so
  no LP fee is charged whatever the tier), funds the hook by
  plain transfer, and the quoter starts pushing quotes.

Prices are token1 raw units per token0 raw unit times `1e36`. For HYPE (18 dp) / USDC (6 dp) at
$72: `72e6 * 1e36 / 1e18 = 72e24`.

## Demo

![The demo page during a one-sided quote: bid open, ask closed, fills as dots](docs/demo.png)

A local demo runs the real hook on anvil behind a one-screen page and records every flow with
Chromium via puppeteer: no quote, quoting from the live HyperCore mid, swaps in all four
directions, refused liquidity and second pool, stale quotes, the rolling cap, band and pause, and
redeem / withdraw.

The page draws the hook's book: the bid and ask as walls on a price axis in bp, the HyperCore mid
and the quote's distance from it, each fill as a dot at its price, and a closed side, stale quote
or pause as it happens. Below it are the rolling cap as a dial, the inventory as tokens held vs
ERC-6909 claims, and the owner's band; on the right are the swap box and the quoter, owner and
outsider controls. The swap box says before each click whether the swap would revert and why
(pause, no quote, stale quote, band, closed side, cap, zero output), in the hook's own order.

```sh
cd demo && PUPPETEER_SKIP_DOWNLOAD=1 npm install && cd ..
demo/record.sh   # fresh anvil -> script/Demo.s.sol -> demo/server.mjs -> demo/record.mjs -> mp4
```

Output: `demo/shadowbook-demo.mp4` (about 3 minutes) and `demo/record-results.txt`, which
checks each step succeeded or failed with the intended error. Needs Foundry, Node, ffmpeg and a
Chrome for Testing build in `~/.cache/puppeteer` (or set `CHROME`). To click through by hand,
start anvil with `--disable-code-size-limit`, run the deploy script, then `node demo/server.mjs`
and open http://127.0.0.1:5173. The demo uses a 60 s max quote age so the recording does not go
stale while it types; production would use about 2 s.

## Build and test

```sh
forge install
forge test                          # 28 Shadowbook + 21 DirectionalFee
cd keeper && npm ci && npm test     # 78 keeper tests; the end-to-end ones need anvil
```

The tests cover bid/ask for all four swap directions, a rounding fuzz test (the hook never pays
more than the quote allows), the band, stale and missing quotes, pause, roles, refused
liquidity, the one-pool binding, the rolling cap, inventory shortfalls, dust inputs, constructor
validation, a native-HYPE pool with `redeem`, skewed and one-sided quotes, and quote ordering
(`asOf` and `seq`).

CI runs `forge fmt --check`, a size check on `src/`, the Forge tests, and the keeper tests (including
the anvil end-to-end run).

DirectionalFee's tests cover the fee in both directions with and without a reference, stale and
far references, the floor and cap, crossing swaps, exact output, the protocol fee, the one-pool
and dynamic-fee binding, roles, reference ordering, and fuzz over prices, references, all fee
parameters, swap amounts and hook data (the distance against |P/R − 1| from squared prices).

## Parts used

- [fabrknt/hl-price-guard](https://github.com/fabrknt/hl-price-guard) `v0.4.1` (git tag):
  `ExposureBudget.Rolling` for the per-window notional cap. v0.4.1 renames a local in
  `ExposureBudget` that shadowed `used(Rolling)`, found while building this hook; no change in
  behavior.
- Not used in DirectionalFee: hl-price-guard's `diffBps` rounds to whole bp, and deriving a price
  distance from sqrt prices doubles that, up to 2 bp of fee error; the hook computes the distance
  in 1e-8 units itself ([hl-price-guard#3](https://github.com/fabrknt/hl-price-guard/issues/3)).

## Next

1. Keeper ([`keeper/`](keeper), design in [`docs/keeper.md`](docs/keeper.md)): quoting, hedging
   and safe stopping are built and paper-tested; next is a first real order on HyperCore testnet,
   then automating the bridge leg (about 5.5 days, hedged in transit).
2. Confirm the native HYPE withdrawal time and cost with a small real withdrawal (the docs give
   5.5 days only for the token bridges). The replay above says a 5.5-day bridge still pays at the
   recorded gap, so this is the next gate.
3. Measure more days, the gap's size and duration, and LP markouts against Elysium's own price.
4. Deploy on Elysium with a small inventory and a narrow band (testnet has no real flow).
5. DirectionalFee: deploy with a small position of our own liquidity next to the existing pools,
   run the reference keeper live, and compare its LP P&L with the replay. If it holds, the hook
   could read HyperCore directly after the ArbOS upgrade instead of trusting a keeper.
6. After the ArbOS upgrade (about four weeks after the 2026-11-09 mainnet), read the book from
   the HyperCore precompile and hedge through `ElysiumCoreWriter`.

## License

Apache-2.0
