"""Elysium HYPE/USDC vs HyperCore HYPE, per minute, recorded as it goes (run it on a schedule).
usage: gap_hourly.py OUT [--hours N] [--from ISO --to ISO]

Same measure as gap.py, from sources that need no archive: Elysium v3/v4 HYPE/USDC swap logs from
the public RPC (they carry blockTimestamp), and HyperCore 1-minute candles (perp HYPE and spot @107;
the API keeps about 3.5 days). Local price per minute = midpoint of median buy and median sell
execution prices; HyperCore price per minute = (open + close) / 2 of that minute's candle.

Writes OUT/YYYYMMDD.jsonl (one row per minute with both buys and sells; minutes already there are
kept), OUT/pools.json (pool tokens, cached), OUT/through.json (the end of the last window covered)
and OUT/README.md (a table per UTC day). Each run covers from the end of the last covered window
(or the last N full hours, default 3, if that is later) to the last full hour, at most 72 hours
back (the candle API keeps about 3.5 days). GitHub starts scheduled runs hours late or drops them,
so a late run catches up on everything since the last one."""
import json, os, sys, time, glob, datetime, collections, statistics as st, urllib.request

R = "https://rpc.elysium.kinetiq.xyz"
HL = "https://api.hyperliquid.xyz/info"
V4 = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"
V3 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
INIT = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438"
WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81"; USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65"; NATIVE = "0x" + "0" * 40
isH = lambda x: x in (WHYPE, NATIVE)
s256 = lambda h: (lambda v: v - (1 << 256) if v >> 255 else v)(int(h, 16))


def post(url, body):
    err = None
    for i in range(8):
        try:
            r = urllib.request.Request(url, json.dumps(body).encode(), {"content-type": "application/json", "user-agent": "curl/8"})
            return json.load(urllib.request.urlopen(r, timeout=60))
        except Exception as e:
            err = e; time.sleep(min(30, 2 ** i))
    raise err


def rpc(m, p):
    j = post(R, {"jsonrpc": "2.0", "id": 1, "method": m, "params": p})
    if "error" in j: raise RuntimeError(j["error"])
    return j["result"]


def block_at(t):
    """First block with timestamp >= t."""
    hi = int(rpc("eth_blockNumber", []), 16); lo = 1
    ts = lambda n: int(rpc("eth_getBlockByNumber", [hex(n), False])["timestamp"], 16)
    while lo < hi:
        m = (lo + hi) // 2
        if ts(m) < t: lo = m + 1
        else: hi = m
    return lo


def get_logs(flt, fr, to, step=4000):
    """Logs for flt in [fr, to], one chunk at a time, halving the chunk when the RPC refuses it
    (its limit is 10,000 logs a call) and growing it back after."""
    s, cur = fr, step
    while s <= to:
        e = min(to, s + cur - 1)
        try:
            yield rpc("eth_getLogs", [dict(flt, fromBlock=hex(s), toBlock=hex(e))])
            s, cur = e + 1, min(step, cur * 2)
        except Exception:  # an RPC error, or the HTTP request failing after its retries
            if cur <= 1: raise
            cur //= 2


def swap_logs(fr, to): return get_logs({"topics": [[V3, V4]]}, fr, to)


PAD = lambda a: "0x" + a[2:].rjust(64, "0")
HYPE_USDC = [PAD(x) for x in (NATIVE, WHYPE, USDC)]


def usdc_held(holder):
    r = rpc("eth_call", [{"to": USDC, "data": "0x70a08231" + holder[2:].rjust(64, "0")}, "latest"])
    return int(r, 16) / 1e6


def identify(logs, pools, scanned, head):
    """pools[key] = [token0, token1, fee, hooks|"v3"]; key = PoolManager+id for v4, address for v3.
    v4: each PoolManager's Initialize logs filtered to HYPE/USDC currencies (thousands of other v4
    pools exist and are never stored), scanned from where the last run stopped (scanned[pm]).
    v3: token0/token1 read once per pool address.
    Either way the contract that holds the tokens (the v3 pool, the v4 PoolManager) must hold at
    least $1,000 of the real USDC, so a contract that only emits Swap events and reports HYPE/USDC
    is ignored. (Checking the factory instead drops real pools: several forks here do not answer a
    standard getPool.) The check is made again on every run for every holder whose swaps are used
    (Minutes.add), so a contract cannot pass once and then empty itself. Returns how many lookups failed. Only positive answers are stored: a pool that fails the check now, or whose
    lookup fails, is looked at again by the next run, so liquidity added later is picked up."""
    failed = 0
    for pm in sorted({l["address"] for l in logs if l["topics"][0] == V4}):
        if scanned.get(pm, -1) >= head: continue
        try:
            if usdc_held(pm) < 1000: continue  # checked again next run
            found = {}
            for chunk in get_logs({"address": pm, "topics": [INIT, None, HYPE_USDC, HYPE_USDC]}, scanned.get(pm, -1) + 1, head, step=5_000_000):
                for l in chunk:
                    d = l["data"][2:]
                    found[pm + l["topics"][1]] = ["0x" + l["topics"][2][26:], "0x" + l["topics"][3][26:], int(d[0:64], 16), "0x" + d[128 + 24:192]]
            pools.update(found); scanned[pm] = head
        except Exception:
            failed += 1  # RPC trouble: this manager's new pools wait for the next run
    call = lambda to, data: rpc("eth_call", [{"to": to, "data": data}, "latest"])
    for a in sorted({l["address"] for l in logs if l["topics"][0] == V3} - set(pools)):
        try:
            t0, t1 = ("0x" + call(a, sel)[-40:] for sel in ("0x0dfe1681", "0xd21220a7"))
            if not (isH(t0) or isH(t1)) or USDC not in (t0, t1): pools[a] = [None, None, 0, "v3"]; continue
            if usdc_held(a) >= 1000: pools[a] = [t0, t1, 0, "v3"]  # otherwise checked again next run
        except Exception:
            failed += 1  # RPC trouble: leave it unknown for this run
    return failed


def candles(coin, t0, t1):
    c = post(HL, {"type": "candleSnapshot", "req": {"coin": coin, "interval": "1m", "startTime": t0 * 1000, "endTime": t1 * 1000}})
    return {int(x["t"]) // 60000: (float(x["o"]) + float(x["c"])) / 2 for x in c}


class Minutes:
    """Per-minute buy and sell prices, last depth per pool and USD volume, fed a chunk of logs at a time."""

    def __init__(self):
        self.buys, self.sells = collections.defaultdict(list), collections.defaultdict(list)
        self.depth, self.vol = collections.defaultdict(dict), collections.Counter()

    def add(self, logs, pools, eligible):
        for l in logs:
            v4 = l["topics"][0] == V4
            key = l["address"] + l["topics"][1] if v4 else l["address"]
            p = pools.get(key)
            if not p or not p[0] or not eligible(l["address"]): continue
            d = l["data"][2:]; w = [d[i:i + 64] for i in range(0, len(d), 64)]
            a0, a1, sp, L = s256(w[0]), s256(w[1]), int(w[2], 16), int(w[3], 16)
            if v4: a0, a1 = -a0, -a1  # v4 deltas are caller-side; make both pool-side
            if isH(p[0]) and p[1] == USDC: h, u, bp = -a0 / 1e18, -a1 / 1e6, L * sp / 2 ** 96 * 0.5e-4 / 1e6
            elif p[0] == USDC and isH(p[1]): h, u, bp = -a1 / 1e18, -a0 / 1e6, (L * 2 ** 96 / sp * 0.5e-4 / 1e6 if sp else 0)
            else: continue
            if h == 0 or u == 0 or h * u > 0 or abs(u) < 5: continue
            m = int(l["blockTimestamp"], 16) // 60
            (self.buys if h > 0 else self.sells)[m].append(abs(u / h)); self.depth[m][key] = bp; self.vol[m] += abs(u)

    def rows(self, perp, spot, t0, t1):
        rows = {}
        for m in sorted(set(self.buys) & set(self.sells)):
            if m not in perp or not t0 <= m * 60 < t1: continue
            loc = (st.median(self.buys[m]) + st.median(self.sells[m])) / 2
            rows[m] = {"m": m, "gap": round((loc / perp[m] - 1) * 1e4, 1), "gapSpot": round((loc / spot[m] - 1) * 1e4, 1) if m in spot else None,
                       "local": round(loc, 4), "perp": round(perp[m], 4), "buys": len(self.buys[m]), "sells": len(self.sells[m]),
                       "usd": round(self.vol[m]), "depthUsdPerBp": round(sum(self.depth[m].values()))}
        return rows


def write(path, text):
    """Whole file or nothing: a run that dies midway leaves the previous file in place."""
    with open(path + ".tmp", "w") as f: f.write(text)
    os.replace(path + ".tmp", path)


def day_of(m): return datetime.datetime.fromtimestamp(m * 60, datetime.timezone.utc).strftime("%Y%m%d")


def summary(out):
    lines = ["# Elysium HYPE vs HyperCore, per UTC day", "",
             "Written by `measure/gap_hourly.py`. Gap = Elysium v3/v4 HYPE/USDC price per minute",
             "(midpoint of median buy and median sell) vs the HyperCore HYPE perp candle; minutes with both buys and sells.", "",
             "| UTC day | minutes | median gap | p10 | p90 | below −50 bp | longest below −50 bp | USD swapped | median depth $/bp |",
             "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for f in sorted(glob.glob(os.path.join(out, "2*.jsonl"))):
        rows = [json.loads(x) for x in open(f)]
        if not rows: continue
        g = sorted(r["gap"] for r in rows); q = lambda x: g[int(x * (len(g) - 1))]
        longest, start, last = 0, None, None
        for r in rows:  # stretches below -50 bp, allowing gaps of up to 5 minutes without data
            if r["gap"] < -50:
                if start is None or r["m"] - last > 5: start = r["m"]
                last = r["m"]; longest = max(longest, last - start + 1)
            elif last is not None and r["m"] - last > 5: start = None
        d = os.path.basename(f)[:8]
        lines.append(f"| {d[:4]}-{d[4:6]}-{d[6:]} | {len(rows)} | {st.median(g):+.0f} bp | {q(.1):+.0f} | {q(.9):+.0f} | {sum(x < -50 for x in g) / len(g):.0%} | {longest} min | ${sum(r['usd'] for r in rows):,} | {st.median(r['depthUsdPerBp'] for r in rows):,.0f} |")
    hf = os.path.join(out, "holes.json")
    if os.path.exists(hf):
        fmt = lambda t: datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M")
        lines += ["", "Not recorded (a run came more than 72 hours after the last, past the candle API's reach): " +
                  ", ".join(f"{fmt(a)} to {fmt(b)} UTC" for a, b in json.load(open(hf))) + "."]
    write(os.path.join(out, "README.md"), "\n".join(lines) + "\n")


def main():
    a = sys.argv[1:]; out = a[0]; os.makedirs(out, exist_ok=True)
    opt = dict(zip(a[1::2], a[2::2]))
    if len(a) % 2 == 0 or set(opt) - {"--from", "--to", "--hours"}: sys.exit(__doc__.split("\n")[1])
    thf = os.path.join(out, "through.json")
    through = json.load(open(thf)) if os.path.exists(thf) else None
    iso = lambda s: int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())
    last_hour = int(time.time()) // 3600 * 3600
    hole = None
    if "--from" in opt or "--to" in opt:
        if not ("--from" in opt and "--to" in opt): sys.exit("--from and --to go together")
        t0, t1 = iso(opt["--from"]), iso(opt["--to"])
        if not last_hour - 72 * 3600 <= t0 < t1 <= last_hour:
            sys.exit("need the last 72 hours (the candle API's reach) <= --from < --to <= the last full hour")
    else:
        t1 = last_hour; t0 = t1 - 3600 * int(opt.get("--hours", 3))
        if through: t0 = min(t0, through)
        if t0 < t1 - 72 * 3600:  # older than the candle API keeps: record any hole and go on
            if through and through < t1 - 72 * 3600: hole = [through, t1 - 72 * 3600]
            t0 = t1 - 72 * 3600
            if hole: print(f"HOLE: {hole} is past the candle API's reach and stays unrecorded", flush=True)
    pf = os.path.join(out, "pools.json"); saved = json.load(open(pf)) if os.path.exists(pf) else {}
    pools, scanned = saved.get("pools", {}), saved.get("scanned", {})
    head = int(rpc("eth_blockNumber", []), 16)
    perp, spot = candles("HYPE", t0, t1), candles("@107", t0, t1)
    held = {}  # the USDC check again for every token holder this run sees, cached pools included

    def eligible(holder):
        if holder not in held: held[holder] = usdc_held(holder) >= 1000
        return held[holder]

    acc = Minutes(); n = 0; failed = 0
    for logs in swap_logs(block_at(t0), block_at(t1) - 1):
        failed += identify(logs, pools, scanned, head); acc.add(logs, pools, eligible); n += len(logs)
        if logs: print(f"  to {datetime.datetime.fromtimestamp(int(logs[-1]['blockTimestamp'], 16), datetime.timezone.utc):%m-%d %H:%M}  logs {n}", flush=True)
    rows = acc.rows(perp, spot, t0, t1)
    print(f"{len(rows)} minutes with both sides, {n} swap logs")
    write(pf, json.dumps({"scanned": scanned, "pools": {k: v for k, v in pools.items() if v[3].startswith("v3") or isH(v[0]) or isH(v[1])}}, indent=0, sort_keys=True))
    byday = collections.defaultdict(dict)
    for m, r in rows.items(): byday[day_of(m)][m] = r
    for d, new in byday.items():
        f = os.path.join(out, d + ".jsonl")
        have = {json.loads(x)["m"]: x.rstrip("\n") for x in open(f)} if os.path.exists(f) else {}
        for m, r in new.items():  # a minute seen again keeps the reading with more swaps
            old = json.loads(have[m]) if m in have else None
            if not old or r["buys"] + r["sells"] > old["buys"] + old["sells"]: have[m] = json.dumps(r, separators=(",", ":"))
        write(f, "".join(have[m] + "\n" for m in sorted(have)))
    # advance only over a window that joins on and whose pool lookups all answered; otherwise the
    # next run starts from the same place and tries again (and records any hole then, once)
    if failed: print(f"{failed} pool lookups failed: {thf} not advanced", flush=True)
    elif through is None or hole or t0 <= through < t1:
        if hole:
            hf = os.path.join(out, "holes.json"); holes = json.load(open(hf)) if os.path.exists(hf) else []
            write(hf, json.dumps(holes + [hole]))
        write(thf, json.dumps(t1))
    summary(out)


if __name__ == "__main__":
    main()
