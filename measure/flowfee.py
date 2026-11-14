"""Elysium v3/v4 HYPE/USDC trades with the reference E around each, for the DirectionalFee replay (poolsim.py).
usage: flowfee.py OUT.json DAY [DAY ...]   (reads data/ely_DAY and data/hl_DAY from sections 1 and 2)

E(t) = HyperCore HYPE perp mid x the median of (Elysium execution price / HL mid) over the previous
30 minutes: Elysium trades tens to hundreds of bp away from HyperCore, so the HL mid alone cannot tell
which way a trade moves the price. Each row: time, execution price px, side s (+1 = user bought HYPE),
USD size, the pool's fee, whether the trade moved its pool toward E, and E at the trade (e0, the HL
book snapshot within 5 s before it), five minutes later (e5, with the basis of the following tape and
the HL mid attached to the last Elysium trade before then, at most 60 s earlier) and five minutes later
with the basis frozen at the trade (e5f: the HL snapshot within 5 s, HyperCore's move only). Rows
without HL snapshots within 5 s for e0 and e5f are dropped."""
import json,glob,sys,bisect,subprocess,collections,statistics as st
WHYPE="0xba876237b0f021a6c6d852d6c26e107997cc5e81"; USDC="0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65"; NATIVE="0x"+"0"*40
V4="0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"; V3="0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
s256=lambda h:(lambda v:v-(1<<256) if v>>255 else v)(int(h,16))
pools=json.load(open("pools_cache.json"))
isH=lambda x:x in (WHYPE,NATIVE)
hu={k:v for k,v in pools.items() if v[0] and ((isH(v[0]) and v[1]==USDC) or (v[0]==USDC and isH(v[1])))}
trades=[]; allmids=[]
for day in sys.argv[2:]:
    anch=[];raw=[]
    for p in glob.glob(f"data/ely_{day}/part_*.jsonl"):
        with open(p) as f:
            a=json.loads(f.readline()); anch.append((a["anchor"],a["t"]))
            for line in f:
                if V4 not in line and V3 not in line: continue
                l=json.loads(line); key=l["a"]+l["tp"][1] if l["tp"][0]==V4 else l["a"]
                if key in hu: raw.append((l,key))
    anch.sort(); AN=[x[0] for x in anch]
    def btime(n):
        i=min(max(bisect.bisect_left(AN,n),1),len(AN)-1); (n0,t0),(n1,t1)=anch[i-1],anch[i]; return t0+(t1-t0)*(n-n0)/(n1-n0)
    for l,key in raw:
        c0,c1,fee,hook=hu[key]; w=[l["d"][2+i:2+i+64] for i in range(0,len(l["d"])-2,64)]
        a0,a1,sp=s256(w[0]),s256(w[1]),int(w[2],16)
        if l["tp"][0]==V4: u0,u1,snd,fee=a0,a1,"0x"+l["tp"][2][26:],int(w[5],16)   # v4: deltas as the user sees them
        else: u0,u1,snd=-a0,-a1,"0x"+l["tp"][1][26:]                                  # v3: deltas as the pool sees them
        h,u=(u0/1e18,u1/1e6) if isH(c0) else (u1/1e18,u0/1e6)
        if h==0 or u==0 or h*u>0: continue
        pp=(sp/2**96)**2*(1e12 if isH(c0) else 1e-12); pp=pp if isH(c0) else 1/pp     # pool price after the swap (USDC per HYPE)
        trades.append(dict(t=btime(l["n"]),n=l["n"],i=l.get("i",0),pool=key,snd=snd,fee=fee/1e2,h=h,u=u,px=abs(u/h),after=pp,tx=l["h"]))
    mids=[]
    for p in sorted(glob.glob(f"data/hl_{day}/*.lz4")):
        for line in subprocess.run(["unlz4","-c",p],capture_output=True,text=True).stdout.splitlines():
            d=json.loads(line)["raw"]["data"]; mids.append((d["time"]/1000,(float(d["levels"][0][0]["px"])+float(d["levels"][1][0]["px"]))/2))
    mids.sort(); allmids+=mids
    for tr in trades:
        if "m" in tr: continue
        i=bisect.bisect_right(mids,(tr["t"],1e18))-1
        tr["m"]=mids[i][1] if i>=0 and tr["t"]-mids[i][0]<30 else None
    trades.sort(key=lambda r:(r["n"],int(r["i"],16) if isinstance(r["i"],str) else r["i"]))
    print(day,len(trades),file=sys.stderr)
allmids.sort()
tr=[r for r in trades if r["m"]]
# reference: the HL mid times the median (execution price / HL mid) over the previous 30 minutes
T=[r["t"] for r in tr]; G=[r["px"]/r["m"] for r in tr]
def gap(t):
    lo=bisect.bisect_left(T,t-1800); hi=bisect.bisect_left(T,t)
    return st.median(G[lo:hi]) if hi-lo>=5 else None
HT=[r["t"] for r in tr]
def E(t):
    i=bisect.bisect_right(HT,t)-1
    g=gap(t)
    return tr[i]["m"]*g if i>=0 and g and t-HT[i]<60 else None
prev={}
out=[]
for r in tr:
    before=prev.get(r["pool"]); prev[r["pool"]]=r["after"]
    k0=bisect.bisect_right(allmids,(r["t"]-0.001,1e18))-1; g00=gap(r["t"]-0.001)
    e0=allmids[k0][1]*g00 if k0>=0 and g00 and r["t"]-allmids[k0][0]<5 else None   # HL mid at t (within 5 s) x basis
    if not e0 or before is None: continue
    s=1 if r["h"]>0 else -1                       # +1 when the user buys HYPE
    e5=E(r["t"]+300)
    if not e5: continue
    k5=bisect.bisect_right(allmids,(r["t"]+300,1e18))-1; g0=gap(r["t"]-0.001)
    e5f=allmids[k5][1]*g0 if k5>=0 and g0 and r["t"]+300-allmids[k5][0]<5 else None   # HL mid at t+300 (within 5 s) x basis frozen at the trade
    if not e5f: continue
    row=dict(t=r["t"],px=r["px"],e0=e0,e5=e5,e5f=e5f,pool=r["pool"],snd=r["snd"],fee=r["fee"],usd=abs(r["u"]),s=s,
             toward=abs(r["after"]/e0-1)<abs(before/e0-1),dev=(before/e0-1)*1e4)
    for hz in (60,300,3600):
        e1=E(r["t"]+hz)
        if e1: row[f"lp{hz}"]=-s*(e1/r["px"]-1)*1e4   # LP P&L in bp, fee included
        j=bisect.bisect_right(HT,r["t"]+hz)-1; g0=gap(r["t"]-0.001)
        if j>=0 and g0 and r["t"]+hz-HT[j]<60: row[f"fx{hz}"]=-s*(tr[j]["m"]*g0/r["px"]-1)*1e4   # basis frozen at t (no later trades)
    out.append(row)
json.dump(out,open(sys.argv[1],"w"))
print("rows",len(out),file=sys.stderr)
