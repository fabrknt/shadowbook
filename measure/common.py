import json,time,urllib.request
R="https://rpc.elysium.kinetiq.xyz"
def rpc(m,p):
    err=None
    for i in range(8):
        try:
            r=urllib.request.Request(R,json.dumps({"jsonrpc":"2.0","id":1,"method":m,"params":p}).encode(),{"content-type":"application/json","user-agent":"curl/8"})
            j=json.load(urllib.request.urlopen(r,timeout=60))
            if "error" in j: raise Exception(j["error"])
            return j["result"]
        except Exception as e: err=e; time.sleep(min(20,2**i))
    raise err
ts=lambda n:int(rpc("eth_getBlockByNumber",[hex(n),False])["timestamp"],16)
def block_at(t):
    lo,hi=1,int(rpc("eth_blockNumber",[]),16)
    while lo<hi:
        m=(lo+hi)//2
        if ts(m)<t: lo=m+1
        else: hi=m
    return lo
def logs(fr,to,step=5000,**f):
    out=[]
    for s in range(fr,to+1,step):
        out+=rpc("eth_getLogs",[dict(fromBlock=hex(s),toBlock=hex(min(to,s+step-1)),**f)])
    return out
