"""What the hook would have made on the recorded days: buy cheap HYPE on Elysium, short it on
HyperCore, carry it out through the bridge, sell it there and close the short.
usage: carry.py GAPDIR [--from ISO --to ISO]   (GAPDIR = the OUT directory of gap_hourly.py)

Flow: Elysium v3/v4 HYPE/USDC swaps (same pools and checks as gap_hourly.py), cached in
measure/data/legs_*.jsonl, netted per transaction, so a sell an aggregator split across pools is
one sell and an arbitrage that buys in one pool and sells in another nets to little or nothing.
A transaction that sold HYPE on net is a sell. The hook takes the whole sell when its bid is at
least what the seller got (USDC received / HYPE sold); it never takes buys (inventory leaves for
the bridge, so the ask stays shut).

Quote: keeper/src/pricing.mjs computeQuote, bid side only, from the last recorded minute before
the swap: gap = Elysium price vs HyperCore spot (the keeper's hlMid); gap <= -minEdge -> bid at
base bp; gap >= +minEdge -> bid shut; between -> base + skew from HYPE held or in transit; never
above the HyperCore perp x (1 - hedgeEdge); no quote when Elysium depth is under 200 USD/bp (the
keeper's minLocalDepthUsdPerBp). Differences from the live keeper: Elysium's price here is the
minute's midpoint of median buy and sell prices, not the live depth-weighted pool price, and
HyperCore prices are 1-minute candle midpoints, not the touch.

Hedge: short on the HyperCore perp at the worse of the quote minute's and the fill minute's perp
price, less the keeper's hedgeSlippageBps and the taker fee, so a move within the fill minute
cannot help the hedge. Carry: HYPE leaves on the canonical bridge and reaches HyperCore spot
`days` later; it is sold at the spot price of the last recorded minute before it arrives, while
the short is closed at that minute's perp price (both taker). Each hour in between the short gets
that hour's funding (HyperCore fundingHistory; positive pays the short) on its size times the
perp price then. USDC returns to Elysium at once (canonical deposits take about a minute).
A lot with no recorded price within 30 minutes before it arrives (mostly lots arriving after the
data ends) is settled with the data's median spot/perp basis, the entry perp price and the mean
funding rate; every table counts them. Closing the short pays the same slippage and fee.

Capital = the USDC the hook starts with. A fill spends it; it comes back when that lot is sold.
Perp margin is not counted (add notional / leverage). The hook buying does not move Elysium's
price here, so the figures are an upper bound on what the flow allowed."""
import json, math, os, sys, bisect, collections, datetime, statistics as st
sys.path.insert(0, os.path.dirname(__file__))
import gap_hourly as g

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = dict(baseBps=5, minEdgeBps=30, skewUsdPerBp=2000, maxSkewBps=20, hedgeEdgeBps=20, minDepth=200,
           slipBps=10, perpFeeBps=4.5, spotFeeBps=7, bridgeBps=0)  # keeper/config/mainnet.example.json


def legs(t0, t1):
    """Every HYPE/USDC swap leg in [t0, t1) as (time, tx, HYPE sold by the user, USDC received by
    the user); negative when the user bought. Cached per UTC day."""
    out = []
    pf = os.path.join(HERE, "data", "legs_pools.json")
    saved = json.load(open(pf)) if os.path.exists(pf) else {}
    pools, scanned = saved.get("pools", {}), saved.get("scanned", {})
    for d0 in range(t0 // 86400 * 86400, t1, 86400):
        f = os.path.join(HERE, "data", f"legs_{g.day_of(d0 // 60)}.jsonl")
        a, b = max(t0, d0), min(t1, d0 + 86400)
        if os.path.exists(f) and json.load(open(f + ".span")) == [a, b]:
            out += [tuple(json.loads(x)) for x in open(f)]; continue
        head, held, rows = int(g.rpc("eth_blockNumber", []), 16), {}, []

        def eligible(holder):
            if holder not in held: held[holder] = g.usdc_held(holder) >= 1000
            return held[holder]

        for logs in g.swap_logs(g.block_at(a), g.block_at(b) - 1):
            g.identify(logs, pools, scanned, head)
            for l in logs:
                v4 = l["topics"][0] == g.V4
                p = pools.get(l["address"] + l["topics"][1] if v4 else l["address"])
                if not p or not p[0] or not eligible(l["address"]): continue
                w = [l["data"][2 + i:66 + i] for i in range(0, 128, 64)]
                a0, a1 = g.s256(w[0]), g.s256(w[1])
                if v4: a0, a1 = -a0, -a1  # pool-side: positive = the pool received it
                if g.isH(p[0]) and p[1] == g.USDC: h, u = a0 / 1e18, -a1 / 1e6
                elif p[0] == g.USDC and g.isH(p[1]): h, u = a1 / 1e18, -a0 / 1e6
                else: continue
                rows.append((int(l["blockTimestamp"], 16), l["transactionHash"], h, u))
            if logs: print(f"  {g.day_of(a // 60)} to {datetime.datetime.fromtimestamp(int(logs[-1]['blockTimestamp'], 16), datetime.timezone.utc):%H:%M}  legs {len(rows)}", flush=True)
        g.write(f, "".join(json.dumps(r) + "\n" for r in rows)); g.write(f + ".span", json.dumps([a, b]))
        g.write(pf, json.dumps({"scanned": scanned, "pools": {k: v for k, v in pools.items() if v[3].startswith("v3") or g.isH(v[0]) or g.isH(v[1])}}))
        out += rows
    return out


def sells(legs):
    """Net per transaction; a transaction that sold HYPE for USDC on net (at least $5) is one sell."""
    tx = {}
    for t, txh, hype, usd in legs:
        x = tx.setdefault(txh, [t, 0.0, 0.0]); x[0] = min(x[0], t); x[1] += hype; x[2] += usd
    return sorted((t, hype, usd) for t, hype, usd in tx.values() if hype > 0 and usd >= 5)


def funding(t0, t1):
    """Hourly funding rates {hour: rate} for the HyperCore HYPE perp; positive pays the short."""
    r, s = {}, t0 * 1000
    while s < t1 * 1000:
        page = g.post(g.HL, {"type": "fundingHistory", "coin": "HYPE", "startTime": s, "endTime": t1 * 1000})
        if not page: break
        for x in page: r[int(x["time"]) // 3_600_000] = float(x["fundingRate"])
        s = int(page[-1]["time"]) + 1
        if len(page) < 500: break
    return r


def run(minutes, flow, fund, days, capital, cfg=CFG):
    """One pass. Totals, plus per UTC day of entry: [fills, USDC paid, entry edge, P&L, lots past the data]."""
    keys = [r["m"] for r in minutes]
    basis = st.median(r["spot"] / r["perp"] - 1 for r in minutes if r["spot"])
    meanf = st.mean(fund.values())
    before = lambda m: bisect.bisect_left(keys, m) - 1  # last recorded minute strictly before m
    cash, lots = capital, []  # lots: [arrive_second, hype, perp_entry_net, entry_second, day]
    tot = dict(fills=0, usd=0.0, edge=0.0, funding=0.0, exit=0.0, fees=0.0, extrap=0, short_cash=0, maxOut=0.0)
    day = collections.defaultdict(lambda: [0, 0.0, 0.0, 0.0, 0])

    def perp_at(m, fallback):
        i = before(m + 1)
        return minutes[i]["perp"] if i >= 0 and m - keys[i] <= 60 else fallback

    def settle(lot):
        nonlocal cash
        arr, h, pe, t0, d = lot
        i = before(arr // 60)  # last recorded minute that ended before the HYPE arrived
        if i >= 0 and minutes[i]["spot"] and arr // 60 - keys[i] <= 30:
            spot, perp = minutes[i]["spot"], minutes[i]["perp"]
        else:  # no recorded price near arrival (mostly past the data): the hedge fixed the price, only the basis is unknown
            perp = pe; spot = pe * (1 + basis); tot["extrap"] += 1; day[d][4] += 1
        perp *= 1 + cfg["slipBps"] / 1e4  # closing the short is a buy IOC
        f = sum(fund.get(hr, meanf) * h * perp_at(hr * 60, pe) for hr in range(t0 // 3600 + 1, arr // 3600 + 1))
        fees = h * (spot * (cfg["spotFeeBps"] + cfg["bridgeBps"]) + perp * cfg["perpFeeBps"]) / 1e4
        tot["funding"] += f; tot["exit"] += h * (spot - perp); tot["fees"] += fees
        # sold for spot, and the short gains pe - perp
        back = h * spot + h * (pe - perp) + f - fees
        cash += back; day[d][3] += back

    for t, h, u in flow:
        m = t // 60
        while lots and lots[0][0] <= t: settle(lots.pop(0))
        i = before(m)
        if i < 0 or m - keys[i] > 5: continue
        q = minutes[i]
        if not q["spot"] or q["depthUsdPerBp"] < cfg["minDepth"]: continue
        mid, gap = q["local"], (q["local"] / q["spot"] - 1) * 1e4
        if gap >= cfg["minEdgeBps"]: continue
        if gap <= -cfg["minEdgeBps"]: bid = cfg["baseBps"]
        else:
            held = sum(x[1] for x in lots) * q["spot"]
            bid = max(0, round(cfg["baseBps"] + max(-cfg["maxSkewBps"], min(cfg["maxSkewBps"], held / cfg["skewUsdPerBp"]))))
        bid_max = q["perp"] * (1 - cfg["hedgeEdgeBps"] / 1e4)
        if mid * (1 - bid / 1e4) > bid_max:
            need = math.ceil((1 - bid_max / mid) * 1e4 - 1e-9)
            if need >= 10_000: continue
            bid = max(bid, need)
        px = mid * (1 - bid / 1e4)
        if px < u / h: continue  # the pools paid the seller more
        cost = h * px
        if cost > cash: tot["short_cash"] += 1; continue
        j = bisect.bisect_left(keys, m)
        now = minutes[j]["perp"] if j < len(keys) and keys[j] == m else q["perp"]
        pe = min(q["perp"], now) * (1 - cfg["slipBps"] / 1e4) * (1 - cfg["perpFeeBps"] / 1e4)
        d = g.day_of(m)
        cash -= cost
        lots.append([t + int(days * 86400), h, pe, t, d])
        tot["fills"] += 1; tot["usd"] += cost; tot["edge"] += h * pe - cost
        x = day[d]; x[0] += 1; x[1] += cost; x[2] += h * pe - cost; x[3] -= cost
        tot["maxOut"] = max(tot["maxOut"], capital - cash)
    while lots: settle(lots.pop(0))
    tot["pnl"] = cash - capital; tot["day"] = dict(day)
    return tot


def main():
    a = sys.argv[1:]; gd = a[0]; opt = dict(zip(a[1::2], a[2::2]))
    rows = []
    for f in sorted(os.listdir(gd)):
        if f.endswith(".jsonl"): rows += [json.loads(x) for x in open(os.path.join(gd, f))]
    for r in rows:  # spot price from the two recorded gaps
        r["spot"] = r["local"] / (1 + r["gapSpot"] / 1e4) if r.get("gapSpot") is not None else None
    rows.sort(key=lambda r: r["m"])
    iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
    t0 = iso(opt["--from"]) if "--from" in opt else rows[0]["m"] * 60
    t1 = iso(opt["--to"]) if "--to" in opt else (rows[-1]["m"] + 1) * 60
    rows = [r for r in rows if t0 <= r["m"] * 60 < t1]
    lg = legs(t0, t1); flow = sells(lg)
    fund = funding(t0 - 3600, t1 + 3600)
    span = (t1 - t0) / 86400
    sold_day = collections.Counter()
    for t, _, u in flow: sold_day[g.day_of(t // 60)] += u
    print(f"{span:.2f} days, {len(rows)} minutes, {len(lg)} swap legs, {len(flow)} transactions that sold HYPE on net for $5 or more (${sum(sold_day.values()):,.0f})")
    print(f"funding mean {st.mean(fund.values()) * 1e4:+.3f} bp/h, spot/perp basis median {st.median(r['spot'] / r['perp'] - 1 for r in rows if r['spot']) * 1e4:+.1f} bp\n")

    # Unlimited cash: how much of the selling the bid wins, at what edge, and what each day's lots made.
    runs = {days: run(rows, flow, fund, days, 1e12) for days in (1, 5.5, 10)}
    r = runs[5.5]
    print("5.5-day bridge, by UTC day of entry:\n")
    print("| UTC day | sells won | bought | share of net selling | edge at entry | P&L of those lots | P&L / bought | exits without a recorded price |")
    print("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for d, (n, usd, edge, pnl, ex) in sorted(r["day"].items()):
        print(f"| {d[:4]}-{d[4:6]}-{d[6:]} | {n:,} | ${usd:,.0f} | {usd / sold_day[d]:.0%} | ${edge:,.0f} ({edge / usd * 1e4:.0f} bp) | ${pnl:,.0f} | {pnl / usd * 1e4:.0f} bp | {ex} of {n} |")
    print(f"\nall: bought ${r['usd']:,.0f}, edge ${r['edge']:,.0f}, funding ${r['funding']:,.0f}, exit basis and slippage ${r['exit']:,.0f}, fees ${-r['fees']:,.0f}, P&L ${r['pnl']:,.0f}; {r['extrap']} of {r['fills']} exits without a recorded price\n")

    # Steady state on full days, per bridge length.
    utc = lambda d: int(datetime.datetime.strptime(d, "%Y%m%d").replace(tzinfo=datetime.timezone.utc).timestamp())
    full = [d for d in sorted(r["day"]) if t0 <= utc(d) and utc(d) + 86400 <= t1]
    print("| days used | bridge days | bought per day | P&L per day | P&L / bought | exits without a recorded price |")
    print("| --- | --- | --- | --- | --- | --- |")
    for sel, label in ((full, "all full days"), (full[-2:], "last 2 full days")):
        for days, x in runs.items():
            usd = st.mean(x["day"][d][1] for d in sel); pnl = st.mean(x["day"][d][3] for d in sel)
            ex = sum(x["day"][d][4] for d in sel) / sum(x["day"][d][0] for d in sel)
            print(f"| {label} ({', '.join(d[4:] for d in sel)}) | {days} | ${usd:,.0f} | ${pnl:,.0f} | {pnl / usd * 1e4:.0f} bp | {ex:.0%} |")


if __name__ == "__main__":
    main()
