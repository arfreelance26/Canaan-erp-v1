import json,glob,sys,torch,numpy as np,time
torch.manual_seed(0); np.random.seed(0); SKIP=[a[7:] for a in sys.argv if a.startswith("--skip=")]; files=[a for a in sys.argv[2:] if a[0]!="-"]; R=[json.loads(l) for f in files for l in open(f)]; R=[r for r in R if r["x"] and not(not r["vis"] and min(r["y"])<=9)]
M=max(len(r["x"]) for r in R); D=len(R[0]["x"][0]); X=np.zeros((len(R),M,D),np.float32); K=np.zeros((len(R),M),bool); Y=np.zeros((len(R),M+1),np.float32); S=np.zeros((len(R),M),np.float32); E=np.full((len(R),M),999.)
for i,r in enumerate(R):
    n=len(r["x"]); X[i,:n]=r["x"]; K[i,:n]=1; S[i,:n]=r["s"]; e=np.array(r["y"]); E[i,:n]=e; w=np.where(e<=7,np.exp(-(e/3.5)**2),0) if r["vis"] else np.zeros(n)
    if w.sum()>0: Y[i,:n]=w/w.sum()
    else: Y[i,M]=1
import zlib; key=np.array([zlib.crc32((r["f"]+str(r["i"]//25 if r.get("tag") else "")).encode())%8 for r in R]); tagv=np.array([r.get("tag") or r["kind"] for r in R]); out=np.isin(tagv,SKIP); va=(key==0)&~out; tr=(key!=0)&~out
mu=X[K].mean(0); sd=X[K].std(0)+1e-3; sd[sd<.02]=1
dev="cuda" if torch.cuda.is_available() else "cpu"; T=lambda a:torch.tensor(a,device=dev); Xt,Kt,Yt=T((X-mu)/sd),T(K),T(Y)
net=torch.nn.Sequential(torch.nn.Linear(D,40),torch.nn.Tanh(),torch.nn.Dropout(.1),torch.nn.Linear(40,18),torch.nn.Tanh(),torch.nn.Linear(18,1)).to(dev); opt=torch.optim.AdamW(net.parameters(),2e-3,weight_decay=.02); EP=260; sch=torch.optim.lr_scheduler.CosineAnnealingLR(opt,EP)
def logits(ix): z=net(Xt[ix]).squeeze(-1).masked_fill(~Kt[ix],-1e4); return torch.cat([z,torch.zeros(len(z),1,device=dev)],1)
def loss(ix): return -(Yt[ix]*torch.log_softmax(logits(ix),1)).sum(1).mean()
I=np.where(tr)[0]; V=np.where(va)[0]; best=(9,None); t0=time.time()
for ep in range(EP):
    net.train(); np.random.shuffle(I)
    for b in range(0,len(I),192):
        ix=T(I[b:b+128]); l=loss(ix); opt.zero_grad(); l.backward(); opt.step()
    sch.step(); net.eval()
    if ep%10==9:
        with torch.no_grad(): v=loss(T(V)).item()
        if v<best[0]: best=(v,{k:p.clone() for k,p in net.state_dict().items()},ep)
net.load_state_dict(best[1]); net.eval()
with torch.no_grad(): Z=net(Xt).squeeze(-1).cpu().numpy(); Z[~K]=-99
def rep(n,ix,sc,th):
    ok=[i for i in ix if R[i]["vis"] and E[i].min()<=7]; top=[E[i][np.argmax(sc[i])]<=8 for i in ok]; no=[sc[i].max() for i in ix if not R[i]["vis"] or R[i]["kind"]=="nopaper"]; yes=[sc[i].max() for i in ok]
    print(f"{n:16} first {100*np.mean(top):.1f}% of {len(ok)}   accept: target {100*np.mean(np.array(yes)>th):.0f}%  nothing {100*np.mean(np.array(no)>th):.0f}% of {len(no)}")
S[~K]=-1; rep("hand rules val",V,S,.2); rep("model val",V,Z,0)
for k in sorted(set(tagv)):
    ix=[i for i in V if tagv[i]==k]
    if any(R[i]["vis"] for i in ix): rep("  "+k,ix,Z,0)
for k in SKIP: rep("NEVER SEEN "+k[:8],[i for i in range(len(R)) if tagv[i]==k],Z,0)
sdn=net.state_dict(); L=[(sdn[f"{i}.weight"].cpu().numpy(),sdn[f"{i}.bias"].cpu().numpy()) for i in (0,3,5)]
json.dump({"mu":mu.round(4).tolist(),"sd":sd.round(4).tolist(),"w":[[w.round(4).tolist(),b.round(4).tolist()] for w,b in L]},open(sys.argv[1],"w")); print("val loss",round(best[0],3),"epoch",best[2],f"{time.time()-t0:.0f}s, frames",len(R))
