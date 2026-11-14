"""Backfill Elysium swap/route logs for a UTC time range. usage: backfill.py START_ISO END_ISO OUTDIR"""
import json,os,sys,time,datetime,urllib.request
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
R="https://rpc.elysium.kinetiq.xyz"
from collect_topics import TOPICS
class TooMany(Exception): pass
def rpc(m,p):
    err=None
    for i in range(10):
        try:
            r=urllib.request.Request(R,json.dumps({"jsonrpc":"2.0","id":1,"method":m,"params":p}).encode(),{"content-type":"application/json","user-agent":"curl/8"})
            j=json.load(urllib.request.urlopen(r,timeout=60))
            if "error" in j:
                if j["error"].get("code")==-32005: raise TooMany()
                raise Exception(j["error"])
            return j["result"]
        except TooMany: raise
        except Exception as e: err=e; time.sleep(min(30,2**i))
    raise err
ts=lambda n:int(rpc("eth_getBlockByNumber",[hex(n),False])["timestamp"],16)
def find(t):
    lo,hi=1,int(rpc("eth_blockNumber",[]),16)
    while lo<hi:
        m=(lo+hi)//2
        if ts(m)<t: lo=m+1
        else: hi=m
    return lo
iso=lambda s:int(datetime.datetime.fromisoformat(s).replace(tzinfo=datetime.timezone.utc).timestamp())
t0,t1,out=iso(sys.argv[1]),iso(sys.argv[2]),sys.argv[3]
os.makedirs(out,exist_ok=True)
b0,b1=find(t0),find(t1)-1
print("blocks",b0,b1,flush=True)
chunks=[(s,min(s+499,b1)) for s in range(b0,b1+1,500)]
def getlogs(s,e):
    """eth_getLogs over [s,e], halving the range when the RPC's 10,000-log limit is hit."""
    try: return rpc("eth_getLogs",[{"fromBlock":hex(s),"toBlock":hex(e),"topics":[TOPICS]}])
    except TooMany:
        if s==e: raise
        m=(s+e)//2; return getlogs(s,m)+getlogs(m+1,e)
def job(c):
    s,e=c; p=f"{out}/part_{s}.jsonl"
    if os.path.exists(p): return
    L=getlogs(s,e)
    a=ts(e)
    with open(p+".tmp","w") as f:
        f.write(json.dumps({"anchor":e,"t":a})+"\n")
        for l in L: f.write(json.dumps({"a":l["address"],"tp":l["topics"],"d":l["data"],"n":int(l["blockNumber"],16),"i":int(l["logIndex"],16),"h":l["transactionHash"]},separators=(",",":"))+"\n")
    os.rename(p+".tmp",p)
done=0
with ThreadPoolExecutor(4) as ex:
    for _ in ex.map(job,chunks):
        done+=1
        if done%100==0: print(done,"/",len(chunks),flush=True)
print("done",flush=True)
