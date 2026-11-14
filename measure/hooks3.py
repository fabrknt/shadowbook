"""The two zero-fee hook pools on 11-10: depth, pool price vs HL mid, swapper cost, who pulls price back."""
import json,glob,bisect,subprocess,collections,statistics as st,math
ely,hl="data/ely_20261110","data/hl_20261110"
ids={"0xac7d228dc26d81b78f2c23e4268d83f1ae711561306d32e0acaa8e5599e4030e":"0773","0xf3ac4f8eedc7d6f26e56d6d41955216fe2a2530891a565e53db50e4b6d186573":"506f"}
V4="0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"
s256=lambda h:int(h,16)-(1<<256 if int(h,16)>>255 else 0)
logs=[];anch=[]
for p in glob.glob(f"{ely}/part_*.jsonl"):
    with open(p) as f:
        a=json.loads(f.readline()); anch.append((a["anchor"],a["t"]))
        for line in f:
            j=json.loads(line)
            if j["tp"][0]==V4 and len(j["tp"])>1 and j["tp"][1] in ids: logs.append(j)
anch.sort(); AN=[x[0] for x in anch]
def btime(n):
    i=bisect.bisect_left(AN,n); i=min(max(i,1),len(AN)-1)
    (n0,t0),(n1,t1)=anch[i-1],anch[i]; return t0+(t1-t0)*(n-n0)/(n1-n0)
mids=[]
for p in sorted(glob.glob(f"{hl}/*.lz4")):
    for line in subprocess.run(["unlz4","-c",p],capture_output=True,text=True).stdout.splitlines():
        d=json.loads(line)["raw"]["data"]; b=float(d["levels"][0][0]["px"]); a=float(d["levels"][1][0]["px"])
        mids.append((d["time"]/1000,(a+b)/2))
mids.sort(); MT=[m[0] for m in mids]
def mid(t):
    i=bisect.bisect_right(MT,t)-1
    return mids[i][1] if 0<=i and t-MT[i]<30 else None
px=lambda sp:(sp/2**96)**2*1e12   # USDC per HYPE (token0 native 18dp, token1 USDC 6dp)
out={}
for pid,k in ids.items():
    R=sorted(((j["n"],int(j.get("i","0x0"),16) if isinstance(j.get("i"),str) else j.get("i",0),k2,j) for k2,j in enumerate(logs) if j["tp"][1]==pid))
    rows=[]
    prev=None
    for n,_,_,j in R:
        w=[j["d"][2+i:2+i+64] for i in range(0,len(j["d"])-2,64)]
        a0,a1,sp,L=s256(w[0]),s256(w[1]),int(w[2],16),int(w[3],16)
        t=btime(n); m=mid(t)
        rows.append(dict(t=t,n=n,h=a0/1e18,u=a1/1e6,after=px(sp),before=prev,L=L,m=m,tx=j["h"]))
        prev=px(sp)
    out[k]=rows
    ok=[r for r in rows if r["m"] and r["before"]]
    print(f"\n== hook {k}: {len(rows)} swaps, matched {len(ok)}")
    # depth: USD to move price 1bp = L * sqrtP * 0.5e-4 in raw token1
    Ls=[r["L"] for r in rows]; sp=2**96*math.sqrt(rows[-1]["after"]/1e12)
    print(" USD per 1bp move (median L): %.0f"%(st.median(Ls)*sp/2**96*0.5e-4/1e6))
    dev=[(r["before"]/r["m"]-1)*1e4 for r in ok]
    print(" pool price vs HL mid before swap, bp: median %.1f  p10 %.1f  p90 %.1f  |dev| median %.1f"%(st.median(dev),sorted(dev)[len(dev)//10],sorted(dev)[9*len(dev)//10],st.median(abs(x) for x in dev)))
    # swapper cost vs HL mid (positive = swapper paid more than mid)
    buck=collections.defaultdict(list)
    for r in ok:
        usd=abs(r["u"]); exe=abs(r["u"]/r["h"])
        cost=(exe/r["m"]-1)*1e4*(1 if r["h"]>0 else -1)   # user receives HYPE (h>0): paid exe vs mid
        b="<$100" if usd<100 else "<$1k" if usd<1e3 else "<$10k" if usd<1e4 else ">=$10k"
        buck[b].append((usd,cost))
    for b in ("<$100","<$1k","<$10k",">=$10k"):
        v=buck[b]
        if v: print(f"  {b:7} n={len(v):5} usd={sum(x for x,_ in v):10,.0f} swapper cost vs mid (usd-wtd) {sum(x*c for x,c in v)/sum(x for x,_ in v):6.2f} bp")
    # trades that move pool price toward HL mid vs away
    tow=aw=0;utow=uaw=0
    for r in ok:
        d0=abs(r["before"]/r["m"]-1); d1=abs(r["after"]/r["m"]-1)
        if d1<d0: tow+=1; utow+=abs(r["u"])
        else: aw+=1; uaw+=abs(r["u"])
    print(f"  toward mid: n={tow} ${utow:,.0f}   away: n={aw} ${uaw:,.0f}")
json.dump(out,open("hooks3_rows.json","w"))
