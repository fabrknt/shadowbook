"""HYPE/USDC flow on Elysium vs HyperCore HYPE perp mid. usage: analyze.py ELY_DIR HL_DIR"""
import json,glob,os,sys,bisect,subprocess,urllib.request,time,collections,statistics as st
R="https://rpc.elysium.kinetiq.xyz"
WHYPE="0xba876237b0f021a6c6d852d6c26e107997cc5e81"; USDC="0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65"; NATIVE="0x"+"0"*40
V4="0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"; V3="0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
INIT="0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438"
def rpc(m,p):
    for i in range(8):
        try:
            r=urllib.request.Request(R,json.dumps({"jsonrpc":"2.0","id":1,"method":m,"params":p}).encode(),{"content-type":"application/json","user-agent":"curl/8"})
            j=json.load(urllib.request.urlopen(r,timeout=60))
            if "error" in j: raise Exception(j["error"])
            return j["result"]
        except Exception as e: err=e; time.sleep(2+i)
    raise err
s256=lambda h:(lambda v:v-(1<<256) if v>>255 else v)(int(h,16))
ely,hl=sys.argv[1],sys.argv[2]
# ---- logs + block->time
logs=[];anch=[]
for p in glob.glob(f"{ely}/part_*.jsonl"):
    with open(p) as f:
        a=json.loads(f.readline()); anch.append((a["anchor"],a["t"]))
        for line in f: logs.append(json.loads(line))
anch.sort(); AN=[x[0] for x in anch]
def btime(n):
    i=bisect.bisect_left(AN,n); i=min(max(i,1),len(AN)-1)
    (n0,t0),(n1,t1)=anch[i-1],anch[i]; return t0+(t1-t0)*(n-n0)/(n1-n0)
# ---- HL mids
mids=[]
for p in sorted(glob.glob(f"{hl}/*.lz4")):
    for line in subprocess.run(["unlz4","-c",p],capture_output=True,text=True).stdout.splitlines():
        d=json.loads(line)["raw"]["data"]; b=float(d["levels"][0][0]["px"]); a=float(d["levels"][1][0]["px"])
        mids.append((d["time"]/1000,(a+b)/2,(a-b)/((a+b)/2)*1e4))
mids.sort(); MT=[m[0] for m in mids]
def mid(t):
    i=bisect.bisect_right(MT,t)-1
    return mids[i][1] if 0<=i and t-MT[i]<30 else None
# ---- pool identification
cache="pools_cache.json"; pools=json.load(open(cache)) if os.path.exists(cache) else {}
v4ids=collections.defaultdict(set); v3=set()
for l in logs:
    if l["tp"][0]==V4: v4ids[l["a"]].add(l["tp"][1])
    elif l["tp"][0]==V3: v3.add(l["a"])
for pm,ids in v4ids.items():
    ids=[i for i in ids if pm+i not in pools]
    for k in range(0,len(ids),50):
        for l in rpc("eth_getLogs",[{"fromBlock":"0x0","toBlock":"latest","address":pm,"topics":[INIT,ids[k:k+50]]}]):
            pools[pm+l["topics"][1]]=["0x"+l["topics"][2][26:],"0x"+l["topics"][3][26:],int(l["data"][2:66],16),"0x"+l["data"][2+128+24:2+192]]
for a in v3:
    if a in pools: continue
    try: pools[a]=["0x"+rpc("eth_call",[{"to":a,"data":sel},"latest"])[-40:] for sel in ("0x0dfe1681","0xd21220a7")]+[int(rpc("eth_call",[{"to":a,"data":"0xddca3f43"},"latest"]),16),"v3"]
    except Exception: pools[a]=[None,None,0,"v3?"]
json.dump(pools,open(cache,"w"))
isH=lambda x:x in (WHYPE,NATIVE)
# ---- trades: (t, venue, hype_signed_user, usdc_signed_user)
tr=[]
for l in logs:
    if l["tp"][0]==V4:
        p=pools.get(l["a"]+l["tp"][1]); d=l["d"][2:]
        if not p: continue
        a0,a1=s256(d[0:64]),s256(d[64:128])   # caller-perspective deltas (+ = user receives)
        if isH(p[0]) and p[1]==USDC: h,u=a0/1e18,a1/1e6
        else: continue
        venue=f"v4:{l['a'][:6]}:fee{p[2]}:hook{p[3][:6]}"
    elif l["tp"][0]==V3:
        p=pools.get(l["a"]); d=l["d"][2:]
        if not p or not p[0]: continue
        a0,a1=s256(d[0:64]),s256(d[64:128])   # pool perspective (+ = pool receives)
        if p[0]==WHYPE and p[1]==USDC: h,u=-a0/1e18,-a1/1e6
        elif p[0]==USDC and p[1]==WHYPE: h,u=-a1/1e18,-a0/1e6
        else: continue
        venue=f"v3:{l['a'][:6]}:fee{p[2]}"
    else: continue
    if h==0 or u==0 or h*u>0: continue
    tr.append((btime(l["n"]),venue,h,u,l["h"]))
print("HL snapshots",len(mids),"median HL spread bps %.2f"%st.median(m[2] for m in mids))
print("HYPE/USDC trades",len(tr))
H=[0,5,30,60,300]
agg=collections.defaultdict(lambda:{"n":0,"usd":0,"edge":[0]*len(H),"miss":0,"sizes":[]})
for t,v,h,u,_ in tr:
    m0=mid(t); g=agg[v]
    if m0 is None: g["miss"]+=1; continue
    px=abs(u/h); usd=abs(u); g["n"]+=1; g["usd"]+=usd; g["sizes"].append(usd)
    # LP pnl in bps of notional when LP takes the other side and marks at HL mid after h seconds
    for k,dt in enumerate(H):
        mk=mid(t+dt) or m0
        lp=(-h)*mk + (-u)            # LP receives -h HYPE (marked) and -u USDC
        g["edge"][k]+=lp
tot={"n":0,"usd":0,"edge":[0]*len(H)}
print(f"\n{'venue':40} {'n':>6} {'USD':>12} {'med$':>7} "+" ".join(f"{'m'+str(x)+'s':>7}" for x in H))
for v,g in sorted(agg.items(),key=lambda kv:-kv[1]["usd"]):
    if not g["usd"]: continue
    print(f"{v:40} {g['n']:6} {g['usd']:12,.0f} {st.median(g['sizes']):7,.0f} "+" ".join(f"{e/g['usd']*1e4:7.1f}" for e in g["edge"]))
    tot["n"]+=g["n"];tot["usd"]+=g["usd"];tot["edge"]=[a+b for a,b in zip(tot["edge"],g["edge"])]
print(f"{'TOTAL':40} {tot['n']:6} {tot['usd']:12,.0f} {'':7} "+" ".join(f"{e/tot['usd']*1e4:7.1f}" for e in tot["edge"]))
# hourly
hr=collections.Counter()
for t,v,h,u,_ in tr: hr[int(t//3600)%24]+=abs(u)
print("\nUSD by UTC hour:"," ".join(f"{k}:{hr[k]/1e3:.0f}k" for k in range(24)))
json.dump(tr,open(f"{ely}/trades.json","w"))
