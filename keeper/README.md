# keeper

Prices, hedges and watches the Shadowbook hook. Design: [`../docs/keeper.md`](../docs/keeper.md).

Each tick (default 1 s):

1. HyperCore: HYPE spot (`@107`) and perp top of book over the websocket `bbo` channel.
2. Elysium: price and depth of the configured HYPE/USDC pools (v3 `slot0`, v4 `extsload`), one
   Multicall3 call; the local price is depth-weighted, ignoring empty pools and outliers.
3. Quote (`src/pricing.mjs`): mid = Elysium's price. Elysium 30 bp or more under HyperCore: bid
   only (`discount`). 30 bp or more over: ask only (`premium`). Otherwise both sides, skewed
   toward the HYPE target. Reserves close a side that would fail. Posted only when the sides
   change, mid moves 1 bp, or the quote is about to expire.
4. Fills: the hook's `Filled` events since the last tick.
5. Hedge (`src/hedge.mjs`): perp position = −(hook HYPE + HYPE in transit − target). Orders under
   $50 are skipped.

Safety (each case has a test):

- No open side ever sits within `hedgeEdgeBps` of HyperCore's perp touch, in any regime.
- Quotes carry `asOf` and a strictly increasing `seq`; the hook refuses late or out-of-order ones.
- A stale or nonsensical HyperCore book closes a live quote at once; no hedge runs on old data.
- Quoting and hedging fail separately. Three hedge errors (including partial fills) or a
  malformed ledger halt the keeper; it then closes both sides and retries until the chain shows it.
- Stopping (SIGINT / SIGTERM) closes the quote, waits for the chain to confirm it closed or
  expired, hedges once more, then exits. A second signal forces exit (`forced-exit`).
- One keeper per state file (lock file). The state file keeps the quote seq across restarts.

## Run

```sh
npm install
# watch Elysium mainnet now, with no hook deployed (hook = zero address in the config):
node bin/keeper.mjs --config config/mainnet.example.json --mode dry --ticks 30
```

Modes: `dry` reads and logs; `paper` posts quotes and simulates the hedge; `live` also sends
HyperCore orders. Files next to the config: `state.json` (quote seq, kept across restarts),
`state.json.lock` (one keeper at a time; remove by hand if left after a crash), and the ledger. Keys come only from the environment: `QUOTER_KEY` (paper, live),
`HL_AGENT_KEY` and `HL_USER` (live). HYPE that has left the hook for the bridge goes in the
ledger file as `{"inTransitHype": n}`, so it stays hedged until sold on HyperCore.

Output is one JSON line per event (`start`, `quote`, `skip`, `fill`, `hedge`, `hedge-error`,
`halt`, `closed`, `final-hedge`, `stop`, and the warnings `unhedged-at-exit`,
`quote-may-be-open-at-exit`, `forced-exit`).

## Reference keeper (DirectionalFee)

`bin/ref.mjs` (`shadowbook-ref`) is a separate keeper for the DirectionalFee hook. Each tick
(default 1 s) it reads the HyperCore spot book and the configured Elysium pools, adds Elysium's
depth-weighted price over the HyperCore spot mid to a 30-minute window, and once the window holds
60 samples over at least 5 minutes, pushes E = HyperCore mid × the window's median with
`setRef(sqrtPriceX96, asOf, seq)` when E moves 2 bp or the live reference nears `maxAge`.

```sh
# compute E from Elysium mainnet with no fee hook deployed (feeHook.address = zero address):
node bin/ref.mjs --config config/mainnet.example.json --mode dry --ticks 420
```

Modes: `dry` computes and logs what it would push; `live` pushes (key `REF_KEEPER_KEY` from the
environment; a state file is required). Config: `elysium.feeHook` (address, pool key,
`hypeIsToken0`, decimals) and `ref` (window, samples, move and refresh thresholds).

Safety (each case has a test):

- Startup refuses the wrong hook or key, the fee hook's own pool among the market pools (it would
  feed its own reference), a token order that disagrees with the pool (it would push the
  reciprocal), and a USD token whose decimals differ from the config.
- A stale, crossed or one-sided HyperCore book, or Elysium depth under 200 USD/bp, pushes
  nothing and adds no sample. The hook falls back to its base fee once the reference ages out.
- `asOf` is the chain time of the block read before the pools, less the HyperCore book's age; a
  tick whose `asOf` would be older than the live reference's waits for fresher data.
- `seq` is written to the state file (synced, then renamed) before each send, so a send that
  lands after a timeout or crash is outranked by the next. One keeper per state file.
- An abort does not wait for a hung tick, and a tick that resumes after stopping does not push.

## Test

```sh
npm test   # 78 tests: units, pricing (with a 5,000-case fuzz), hedge, mocked HyperCore client,
           # failure handling with fake venues, the reference keeper, and anvil end-to-end runs
           # (needs anvil + forge)
```

The end-to-end test deploys the real hook and a market pool at $70 with `script/Demo.s.sol`,
runs the keeper in paper mode with HyperCore fixed at $71, and checks: the quote follows the
market pool with the ask closed, a fill is hedged with the same HYPE short, a stale feed stops
quoting, hedge failures halt and close both sides, and a premium opens only the ask. A second
end-to-end test runs the reference keeper live against the DirectionalFee pool the same script
deploys: it pushes E at the market price, and after HyperCore moves up 1% a HYPE buy (toward E)
pays about 100 bp, as quoted by `getFee`, while a sell pays the 30 bp base.

## Not done yet

- `live` has not sent a real HyperCore order: order building and response handling are tested
  against a mocked client only. Try it on HyperCore testnet first (`"isTestnet": true`).
- Maker hedging (resting orders) and funding monitoring.
- Redeem, withdraw and bridging stay manual (owner key), with the ledger file updated by hand.
