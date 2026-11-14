import json,glob,bisect,subprocess,statistics as st
tr=json.load(open("data/ely_20261110/trades.json"))
mids=[]
for p in sorted(glob.glob("data/hl_20261110/*.lz4")):
    for line in subprocess.run(["unlz4","-c",p],capture_output=True,text=True).stdout.splitlines():
        d=json.loads(line)["raw"]["data"]; b=float(d["levels"][0][0]["px"]); a=float(d["levels"][1][0]["px"])
        mids.append((d["time"]/1000,(a+b)/2))
mids.sort(); MT=[m[0] for m in mids]
print("HL range",MT[0],MT[-1],len(mids)," ely range",min(t[0] for t in tr),max(t[0] for t in tr))
def mid(t):
    i=bisect.bisect_right(MT,t)-1
    return mids[i][1] if 0<=i and t-MT[i]<30 else None
S=[(t,abs(u/h)) for t,v,h,u,_ in tr if abs(u)>20 and "fee0:" in v or "fee837" in v][::5]
def score(off):
    d=[abs(p/m-1)*1e4 for t,p in S if (m:=mid(t+off))]
    return (st.median(d),len(d)) if d else (None,0)
for off in range(-7200,7201,600): print(off,score(off))
import collections
print("hourly signed gap (Elysium median exec / HL mid - 1, bp), trades with |u|>20 on fee0/fee837 pools")
g=collections.defaultdict(list)
for t,p in S:
    m=mid(t)
    if m: g[int(t//3600)%24].append((p/m-1)*1e4)
for h in range(24): 
    v=g[h]; print(h, len(v), round(st.median(v),1) if v else None, round(sorted(v)[len(v)//10],1) if v else None, round(sorted(v)[9*len(v)//10],1) if v else None)
