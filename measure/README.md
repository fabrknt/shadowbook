# measure

Scripts behind the numbers in the top-level README: HYPE/USDC flow on Elysium mainnet, matched
against the HyperCore HYPE mid. Python 3 standard library only, plus `unlz4` and the AWS CLI for
the HyperCore archive. Nothing needs to run live: both sides are fetched after the fact.

## 1. Elysium logs

```sh
python3 backfill.py 2026-11-10T00:00:00Z 2026-11-11T00:00:00Z data/ely_20261110
```

Fetches swap and routing logs (`collect_topics.py`: v2/v3/v4/DLMM swaps, aggregator and solver
events) from the public RPC `https://rpc.elysium.kinetiq.xyz` in 500-block chunks on 4 threads,
writing `part_*.jsonl` with block timestamps. One day takes about 10 minutes; the RPC rate-limits
and the script retries with backoff.

## 2. HyperCore book

The HyperCore L2 archive is requester-pays, perp only, a snapshot about every 5.4 s, and lands
1–2 days late:

```sh
mkdir -p data/hl_20261110
for h in $(seq 0 23); do
  aws s3 cp --request-payer requester \
    s3://hyperliquid-archive/market_data/20261110/$h/l2Book/HYPE.lz4 data/hl_20261110/$h.lz4
done
```

## 3. Match

```sh
python3 analyze.py data/ely_20261110 data/hl_20261110
```

Picks HYPE/USDC trades (WHYPE and native HYPE) from v3 and v4 pools, prices each against the
nearest HL mid within 30 s, and prints volume per venue and hour plus LP markouts at 0, 5, 30,
60 and 300 s. Pool ids are cached in `pools_cache.json`; matched trades go to
`data/ely_*/trades.json`. Trades with no HL snapshot within 30 s are dropped, so matched volume
undercounts (about 27% on 2026-11-10).

## 4. Where flow enters

```sh
python3 sources.py data/ely_20261110/trades.json 250
```

Samples up to 250 trades per venue, weighted by USD size, and counts `tx.to` (router, solver,
aggregator, 4337 EntryPoint). Output in `sources_out.json`. The ERC-4337 paymaster column is
wrong (known parsing bug); ignore it.

## 5. Zero-fee hook pools and the HyperCore gap

```sh
python3 hooks3.py   # depth, pool price vs HL mid, swapper cost by size, for the two zero-fee hook pools
python3 lag.py      # gap between Elysium execution prices and the HL mid: offset search and hourly medians
```

Both read `data/ely_20261110` and `data/hl_20261110` (paths are fixed in the scripts). `lag.py`
shows that no time offset closes the gap, so it is a price difference, not a clock error.

```sh
python3 gap.py 20261109 20261110 20261111
```

`gap.py` takes the per-minute local price (midpoint of median buy and median sell across v3/v4
HYPE/USDC pools) against the HL mid, and prints the gap distribution, hourly medians, stretches
below −50 bp, and pool depth (USD per 1 bp, from each pool's in-range liquidity). Run
`analyze.py` on a day first so its pools are in `pools_cache.json`. `backfill.py` halves a block
range when the RPC's 10,000-log limit is hit (launch day needs it).

## 6. Recorded hourly when you run it on a schedule

```sh
python3 gap_hourly.py OUT                 # from where the last run stopped to the last full hour
python3 gap_hourly.py OUT --from 2026-11-13T01:00:00Z --to 2026-11-13T06:00:00Z  # within the last 72 hours
```

The same per-minute measure as `gap.py`, from sources that need no archive: the v3/v4 swap logs
(the RPC returns `blockTimestamp` with each log) and HyperCore 1-minute candles, perp `HYPE` and
spot `@107`, taking each minute's (open + close) / 2. The candle API keeps about 3.5 days, so a
backfill can reach only that far. Writes one JSON line per minute to `OUT/YYYYMMDD.jsonl`, keeps
minutes already written (a minute seen again keeps the reading with more swaps), caches pool
tokens and how far each v4 PoolManager has been scanned in `OUT/pools.json`, and rewrites
`OUT/README.md` as a table per UTC day.

A swap counts only if the contract holding the pool's tokens (the v3 pool, or the v4 PoolManager)
holds at least $1,000 of the real USDC, checked on every run. A contract that only emits Swap
events is ignored. Checking each pool's factory instead would drop real pools: the main v3 pool
(0x9779) and 0xd329 come from forks that do not answer a standard `getPool`.

To keep a record, run it on a schedule (for example hourly from cron) with the same `OUT`. Each
run starts where the last one stopped (`OUT/through.json`; at least the last 3 hours, at most 72
hours back, inside the candle API's 3.5 days) and ends at the last full hour, so a late run
catches up on everything since the last one. A run that comes more than 72 hours after the last
records the older part in `OUT/holes.json` and the daily table. `through.json` does not move when
a pool lookup failed, so the next run covers that window again. A run takes about a minute per 3
hours covered.

**Correction.** An earlier version of the top-level README called the flow "not visibly toxic"
because LP markouts against the HL mid were flat. That average mixed buys and sells, so the
Elysium–HyperCore gap cancelled out; the markouts in step 3 are not meaningful until they are
measured against Elysium's own price.

`data/` and the caches are git-ignored.

## 7. Would carrying it out pay

```sh
python3 carry.py GAPDIR --to 2026-11-13T01:00Z   # GAPDIR = the OUT directory of gap_hourly.py (section 6)
```

Replays the keeper's bid (`keeper/src/pricing.mjs` `computeQuote`, bid side) against every
Elysium transaction that sold HYPE on net for $5 or more, with the per-minute rows recorded in section 6 as the
prices. Swap legs come from the same pools and USDC check as `gap_hourly.py` and are netted per
transaction hash, so an aggregator's split across pools is one sell and an arbitrage across pools
nets out. The quote for a swap comes from the last recorded minute before it: the gap against
HyperCore spot decides the regime, the bid never sits above the perp x (1 - 20 bp), and minutes
with under 200 USD/bp of Elysium depth get no quote. The hook takes a sell when its bid is at least
what the seller got. Each fill is shorted at the worse of the quote minute's and the fill minute's
perp price, less 10 bp slippage and 4.5 bp taker fee; it reaches HyperCore spot after the bridge
time and is sold at the last recorded minute before arrival (7 bp spot fee), closing the short
(again 10 bp slippage and the taker fee);
hourly funding is paid on the size at that hour's perp price. A lot with no recorded price within
30 minutes before it arrives (mostly lots arriving after the data ends) uses the median spot/perp
basis and the mean funding rate, and every table counts them.

Differences from the live keeper: Elysium's price is the minute's midpoint of median buy and sell
prices rather than the live depth-weighted pool price, HyperCore prices are 1-minute candle
midpoints rather than the touch, and the hook's buying does not move Elysium's price. Perp margin
is not counted. Swap legs are cached in `data/legs_*.jsonl`.

## 8. DirectionalFee: fees by direction against a reference

```sh
python3 flowfee.py rows.json 20261109 20261110 20261111   # needs data/ely_* and data/hl_* (sections 1, 2)
python3 poolsim.py rows.json
```

`flowfee.py` lists each Elysium v3/v4 HYPE/USDC trade with its execution price, side, size and the
reference E: the HyperCore HYPE perp mid (archive snapshot within 5 s) times the median of
(Elysium execution price / HL mid) over the previous 30 minutes. It gives E at the trade (HL
snapshot within 5 s), five minutes later with the following tape's basis (`e5`: the HL mid attached
to the last Elysium trade before then, at most 60 s earlier, as in the original measure), and five
minutes later with the basis frozen at the trade (`e5f`: HL snapshot within 5 s, HyperCore's move
only); rows without a snapshot within 5 s at the trade and for `e5f` are dropped
(90,844 rows on 11-09 to 11; `poolsim.py` then drops trades more than 5% from E, leaving 89,741).

`poolsim.py` places one new pool with its own price and a linear depth (USD per bp), and replays
the trades in order. Each trade fills there until the pool's marginal all-in price (its price after
the fill, with fee) reaches the average price that trader actually got, as an aggregator equalising
marginal prices would (this fills less than comparing average prices), capped by the trader's gross
cash; the other pools keep their
recorded prices. The fee is set from the pool price before each swap, as the hook does; "split"
sends each fill in 20 pieces that each re-read the fee (more pieces lower the directional result a
little further, so 20 is an example, not a bound). Arbitrage against the median of the last 60 s of executions, with a cost of 10 or
30 bp, is a sensitivity: that median is not an executable price. Every fill is marked to E five
minutes later. It compares a fixed 30 bp fee with the hook's defaults (toward E: max(30 bp, 1× the
distance) up to 300 bp; away: 30 bp) at $200 and $800 per bp; the top-level README quotes the
no-arbitrage rows.
