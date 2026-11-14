"""Elysium HYPE/USDC local price vs HyperCore HYPE mid, per minute, over several days.
usage: gap.py DAY [DAY...]   (DAY = 20261110; reads data/ely_DAY and data/hl_DAY)
Local price per minute = midpoint of median buy and median sell execution prices across v3/v4
HYPE/USDC pools (fees and impact cancel to first order). Depth = sum over pools of USD per 1 bp
move, from each pool's last (L, sqrtP) in the minute."""
import json,glob,bisect,subprocess,collections,statistics as st,math,sys,os
V4="0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"
V3="0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
WHYPE="0xba876237b0f021a6c6d852d6c26e107997cc5e81"; USDC="0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65"; NATIVE="0x"+"0"*40
s256=lambda h:int(h,16)-(1<<256 if int(h,16)>>255 else 0)
pools=json.load(open("pools_cache.json"))
isH=lambda x:x in (WHYPE,NATIVE)
def day(D):
    logs=[];anch=[]
    for p in glob.glob(f"data/ely_{D}/part_*.jsonl"):
        with open(p) as f:
            a=json.loads(f.readline()); anch.append((a["anchor"],a["t"]))
            for line in f:
                j=json.loads(line)
                if j["tp"][0] in (V4,V3): logs.append(j)
    anch.sort(); AN=[x[0] for x in anch]
    def btime(n):
        i=bisect.bisect_left(AN,n); i=min(max(i,1),len(AN)-1)
        (n0,t0),(n1,t1)=anch[i-1],anch[i]; return t0+(t1-t0)*(n-n0)/(n1-n0)
    mids=[]
    for p in glob.glob(f"data/hl_{D}/*.lz4"):
        for line in subprocess.run(["unlz4","-c",p],capture_output=True,text=True).stdout.splitlines():
            d=json.loads(line)["raw"]["data"]; b=float(d["levels"][0][0]["px"]); a=float(d["levels"][1][0]["px"])
            mids.append((d["time"]/1000,(a+b)/2))
    mids.sort(); MT=[m[0] for m in mids]
    def mid(t):
        i=bisect.bisect_right(MT,t)-1
        return mids[i][1] if 0<=i and t-MT[i]<60 else None
    buys=collections.defaultdict(list); sells=collections.defaultdict(list); depth=collections.defaultdict(dict); vol=collections.Counter()
    miss=0
    for l in logs:
        key=l["a"]+l["tp"][1] if l["tp"][0]==V4 else l["a"]
        p=pools.get(key)
        if not p or not p[0]:
            miss+=1; continue
        d=l["d"][2:]; w=[d[i:i+64] for i in range(0,len(d),64)]
        a0,a1,sp,L=s256(w[0]),s256(w[1]),int(w[2],16),int(w[3],16)
        if l["tp"][0]==V4: a0,a1=-a0,-a1     # v4 deltas are caller-side; make both pool-side
        if isH(p[0]) and p[1]==USDC: h,u,usd_bp=-a0/1e18,-a1/1e6,L*sp/2**96*0.5e-4/1e6
        elif p[0]==USDC and isH(p[1]): h,u,usd_bp=-a1/1e18,-a0/1e6,L*2**96/sp*0.5e-4/1e6 if sp else 0
        else: continue
        if h==0 or u==0 or h*u>0 or abs(u)<5: continue
        t=btime(l["n"]); m=int(t//60)
        (buys if h>0 else sells)[m].append(abs(u/h)); depth[m][key]=usd_bp; vol[m]+=abs(u)
    rows=[]
    for m in sorted(set(buys)&set(sells)):
        hm=mid(m*60+30)
        if not hm: continue
        loc=(st.median(buys[m])+st.median(sells[m]))/2
        rows.append((m,(loc/hm-1)*1e4,sum(depth[m].values()),vol[m]))
    return rows,miss
allrows={}
for D in sys.argv[1:]:
    if not os.path.isdir(f"data/ely_{D}"): continue
    rows,miss=day(D); allrows[D]=rows
    g=[r[1] for r in rows]
    if not g: print(D,"no rows (unknown pools:",miss,")"); continue
    q=lambda x:sorted(g)[int(x*(len(g)-1))]
    print(f"\n== {D}: {len(rows)} minutes with both sides (unknown-pool swaps skipped: {miss})")
    print(f"  gap bp: median {st.median(g):.0f}  p10 {q(.1):.0f}  p90 {q(.9):.0f}   below -50: {sum(x<-50 for x in g)/len(g):.0%}  above +50: {sum(x>50 for x in g)/len(g):.0%}")
    hr=collections.defaultdict(list)
    for m,x,_,_ in rows: hr[m//60%24].append(x)
    print("  hourly median:", " ".join(f"{h}:{st.median(hr[h]):.0f}" for h in range(24) if hr[h]))
    # episodes: consecutive minutes (gaps <=5 min) with gap < -50 bp
    ep=[];cur=None
    for m,x,dp,_ in rows:
        if x<-50:
            if cur and m-cur[1]<=5: cur[1]=m; cur[2].append(x); cur[3].append(dp)
            else:
                if cur: ep.append(cur)
                cur=[m,m,[x],[dp]]
    if cur: ep.append(cur)
    durs=[e[1]-e[0]+1 for e in ep]
    if ep:
        print(f"  episodes below -50bp: {len(ep)}, duration min median {st.median(durs)} max {max(durs)}, total {sum(durs)} min")
        # USD to close: depth(USD per bp) * |gap| at episode median
        close=[st.median(e[3])*abs(st.median(e[2])) for e in ep]
        print(f"  USD to push Elysium back to HL mid per episode (depth x gap): median {st.median(close):,.0f}  max {max(close):,.0f}")
    dp=[r[2] for r in rows]; print(f"  total v3/v4 depth, USD per bp: median {st.median(dp):,.0f}")
json.dump(allrows,open("gap_rows.json","w"))
