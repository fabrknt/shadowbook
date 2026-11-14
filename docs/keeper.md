# Keeper design

The keeper is the off-chain half of Shadowbook. It prices the hook's quote, hedges what the hook
fills, and moves inventory between Elysium and HyperCore. The quoting and hedging loop is built in
[`keeper/`](../keeper) (paper-tested on anvil, observing Elysium mainnet in dry mode); inventory
moves through the bridge are still manual. The hook's interface (`setQuote(mid, bidBps, askBps,
asOf, seq)`, `CLOSED`, `maxAge`, band, cap) is shaped for it.

## What it is for

Elysium's HYPE price is not tied to HyperCore's (see the README): entering Elysium takes about a
minute, leaving takes about 5.5 days through the canonical bridge or 1.7–3.1% through a fast
bridge. On 2026-11-10 and 11-11 users sold a net $220K–330K of HYPE a day on Elysium and the
price sat 42–152 bp (daily medians) below HyperCore.

The keeper turns that into a trade: buy HYPE on Elysium at a discount through the hook, short the
same amount of HYPE perp on HyperCore at once, carry the HYPE out through the canonical bridge,
sell it on HyperCore and close the short.

## Loop

Every second (Elysium timestamps are whole seconds; production `maxAge` is about 2 s):

1. **Read HyperCore.** HYPE perp and spot (@107) top of book over the HL websocket `bbo` channel
   (`l2Book` and `allMids` pushed only every 10 s when measured). Use the spot mid; perp and spot
   agreed within about 6 bp on 11-09 to 11-11.
2. **Read Elysium.** The HYPE/USDC pools' current price and in-range depth (v3 `slot0`, v4
   `extsload`), in one Multicall3 call. The local price is depth-weighted, ignoring empty pools
   and pools more than 100 bp from the median; under $200 of total depth per bp, no quote.
3. **Price.** `mid = local price`, not the HyperCore mid. Quoting the HyperCore mid while Elysium
   is 1% cheaper makes the hook the exit for every arbitrageur and fills one way until
   inventory runs out.
4. **Skew by inventory.** Target HYPE inventory `T` and current `I` (real + claims + in transit):
   - discount (local below HyperCore by more than the round-trip cost): `bidBps` small, ask
     `CLOSED` or wide. The hook buys HYPE.
   - no discount: both sides at a base distance (5 bp), wider on the side that would push `I`
     away from `T`.
   - premium (local above HyperCore): ask only, the mirror case.
   - `bid ≤ mid ≤ ask` always holds in the contract, so a skew can never cross itself.
   - Whatever the regime or skew, an open bid stays at least `hedgeEdgeBps` (20) under
     HyperCore's perp bid and an open ask that far over its ask, so no fill is worth less than
     its hedge, and a manipulated Elysium pool can only make the quote worse, not a loss. Live
     mode refuses to start unless the edge covers the hedge's IOC slippage plus taker fee.
5. **Post** `setQuote` from the quoter key when the sides change, the price moves 1 bp, or the
   quote is about to expire. It carries `asOf` (the block time of the tick's reads) and the next
   `seq`; the seq is written to a state file before broadcast, so a restart cannot reuse it. Gas: about 40K gas at Elysium's 0.1 gwei minimum base fee, so one update a
   second costs roughly 0.35 HYPE a day.

## Hedge

Every tick, set the HyperCore HYPE perp position to `-(I - T)` (short the HYPE the hook holds
above target, including HYPE in the bridge), from fresh reads of the hook's inventory; the
`Filled` events are logged. Orders are IOC limits 10 bp through the touch; under $50 is skipped.
A resting maker order first is a later improvement.

A hedge never runs on an old view: it is skipped if the hook read is more than 5 s old or the
perp book is stale or nonsensical. Three hedge errors in a row (a rejection, an exception, or a
partial fill) halt the keeper, which closes both sides on-chain and keeps retrying the close
until the chain shows it.

## Inventory flow

```
HyperCore USDC ──sendAsset──▶ HyperEVM USDC ──canonical deposit (~1 min)──▶ Elysium USDC ──▶ hook
hook HYPE ──redeem / withdraw──▶ Elysium HYPE ──ArbSys withdrawal (~5.5 days)──▶ HyperEVM HYPE
          ──▶ HyperCore spot ──sell──▶ USDC, close the matching perp short
```

- USDC goes in fast, so the hook's buying power is limited by capital, not by the bridge.
- HYPE comes out slowly. It stays hedged by the perp short the whole time it is in transit.
- `redeem` and `withdraw` are owner-only. Phase 1 runs them once a day from the owner key by
  hand; an `operator` role limited to redeeming and withdrawing to fixed addresses can come later.
- The native HYPE withdrawal time is not stated in the Elysium docs (5.5 days is given for the
  token bridges). Confirm with a small real withdrawal before sizing anything.

## Economics (measured 2026-11-09 to 11-12)

Per round trip of about six days, in bp of notional:

| | bp |
| --- | --- |
| discount captured (`d`, set by the bid) | +d |
| HyperCore funding received on the short (mean 0.00086%/h over 83 h) | about +11 |
| HL perp open and close, spot sell (base-tier taker; maker is lower) | about −16 |
| canonical bridge | gas only |
| net | about d − 5 |

At `d = 80 bp` and $250K bought a day, that is about $1.9K a day. Inventory turns about every
six days while it is carried through the bridge, hedged. A fast bridge (Relay quoted
170–310 bp to leave) costs more than the discount and is not used.

Caveats: three days of data, the first three after launch; funding can turn negative; anyone
can run the same trade with a plain arbitrage bot against the pools, so the gap may shrink. The
hook's edge over such a bot is that aggregator sell flow reaches it directly, without the
25–30 bp pool fees and without moving thin pools ($200–900 of depth per bp in total).

## Keys and limits

| Key | Holds | Can lose at most |
| --- | --- | --- |
| owner (cold) | inventory, band, cap, pause, redeem, withdraw | everything; keep offline |
| quoter (hot, on the keeper host) | `setQuote` only | inventory sold at the band edge, up to the cap per window |
| HL API wallet | trading on the hedge account, no withdrawals | the hedge account's margin |

Set the band each day around the expected range (for example ±10% of the HyperCore price) and the
cap to what the hedge can absorb within a few seconds.

## Failure modes

| What fails | What happens | Action |
| --- | --- | --- |
| keeper asked to stop (SIGINT / SIGTERM) | closes both sides, waits until the chain shows no fillable quote (closed or expired by chain time), hedges once more from fresh reads, then exits | a second signal forces exit and logs `forced-exit` |
| keeper process killed | quote goes stale after `maxAge`; swaps revert | restart: the state file keeps the quote seq, and a quote sent before the crash still counts as possibly in flight |
| HyperCore feed stale or nonsensical | keeper closes a live quote at once and stops quoting; resumes when fresh | none |
| quote transaction delayed | lands only if its `asOf` is within `maxAge` and its `seq` is the newest; otherwise reverts | none |
| hedge rejected or partly filled 3 times | halt: both sides closed on-chain, retried until it lands | hedge by hand, then restart |
| ledger file malformed | halt as above | fix the file, restart |
| two keepers on one state file | the second refuses to start (lock file) | a leftover lock is removed by hand |
| quoter key leaked | attacker can quote inside the band, up to the cap | owner: `setPaused(true)`, `setQuoter(new)` |
| Elysium halts | fills stop; HYPE in transit unaffected | wait |
| bridge delayed past 5.5 days | perp short held longer, funding risk | monitor, size down |

## Reference keeper for DirectionalFee

The DirectionalFee hook needs only a reference price, not quotes or hedges, so it has its own
small keeper (`keeper/src/refkeeper.mjs`, `bin/ref.mjs`) sharing the HyperCore feed, the Elysium
pool reads and the `asOf`/`seq` rules with the quoting keeper. E = HyperCore spot mid × the
30-minute median of Elysium's depth-weighted pool price over it. The two keepers can run side by
side with separate keys and state files. Failure is safe by design: if the reference keeper stops,
the hook's reference ages out and every swap pays the base fee. Run modes, safety rules and tests
are in [`keeper/README.md`](../keeper/README.md).

## Later (after the ArbOS upgrade, about early December)

Read the HyperCore book from Elysium's precompile and hedge through `ElysiumCoreWriter`, so the
hedge can be sent from Elysium itself, in the same flow as the fill.
