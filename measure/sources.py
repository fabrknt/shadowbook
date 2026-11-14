"""Where does HYPE/USDC flow enter? Samples trades per venue (USD-weighted), resolves tx.to / tx.from / 4337 paymaster."""
import json,sys,random,collections,time,urllib.request
R="https://rpc.elysium.kinetiq.xyz"
UOE="0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f"
def batch(calls):
    res=[None]*len(calls); todo=list(range(len(calls)))
    for rnd in range(10):
        nxt=[]
        for i in range(0,len(todo),15):
            ch=todo[i:i+15]
            body=[{"jsonrpc":"2.0","id":k,"method":calls[k][0],"params":calls[k][1]} for k in ch]
            try:
                r=urllib.request.Request(R,json.dumps(body).encode(),{"content-type":"application/json","user-agent":"curl/8"})
                for x in json.load(urllib.request.urlopen(r,timeout=60)):
                    (res.__setitem__(x["id"],x["result"]) if x.get("result") is not None else nxt.append(x["id"]))
            except Exception: nxt+=ch
            time.sleep(0.3)
        todo=nxt
        if not todo: break
        time.sleep(3)
    return res
tr=json.load(open(sys.argv[1])); N=int(sys.argv[2]) if len(sys.argv)>2 else 250
byv=collections.defaultdict(list)
for t,v,h,u,hs in tr: byv[v].append((abs(u),hs))
tot=collections.Counter({v:sum(x[0] for x in L) for v,L in byv.items()})
random.seed(7)
out={}
for v,usd in tot.most_common(8):
    L=byv[v]; s=random.choices(L,weights=[x[0] for x in L],k=min(N,len(L)))  # USD-weighted
    hs=list({x[1] for x in s})
    txs=dict(zip(hs,batch([("eth_getTransactionByHash",[h]) for h in hs])))
    ep=[h for h in hs if txs[h] and txs[h]["to"]=="0x4337084d9e255ff0702461cf8895ce9e3b5ff108"]
    rc=dict(zip(ep,batch([("eth_getTransactionReceipt",[h]) for h in ep])))
    to=collections.Counter(); frm=set(); pm=collections.Counter()
    for amt,h in s:
        t=txs.get(h)
        if not t: continue
        to[t["to"]]+=amt; frm.add(t["from"])
        if h in rc and rc[h]:
            for l in rc[h]["logs"]:
                if l["topics"][0]==UOE: pm["0x"+l["data"][2+64*3+24:2+64*4]]+=amt/ max(1,sum(1 for x in rc[h]["logs"] if x["topics"][0]==UOE))
    S=sum(to.values())
    print(f"\n== {v}  ${usd:,.0f}/day  sample={len(s)} distinct_tx={len(hs)} distinct_from={len(frm)}")
    for a,x in to.most_common(6): print(f"   to {a}  {x/S*100:5.1f}%")
    for a,x in pm.most_common(3): print(f"   paymaster {a}  {x/S*100:5.1f}%")
    out[v]={"to":to.most_common(10),"pm":pm.most_common(5)}
json.dump(out,open("sources_out.json","w"))
