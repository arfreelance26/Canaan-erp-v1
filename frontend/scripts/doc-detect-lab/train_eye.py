"""Trains the eye: python eye.py out.pt minutes [--noreal] dirs..."""
import sys,json,glob,time,numpy as np,torch,torch.nn.functional as F,cv2
from net import Net
out,mins=sys.argv[1],float(sys.argv[2]); NOREAL="--noreal" in sys.argv; dirs=[a for a in sys.argv[3:] if a[0]!="-"]; dev="cuda"; torch.manual_seed(1); L,S=192,96
X=[];Q=[];T=[]
for d in dirs:
    for f in sorted(glob.glob(d+"/*.json")):
        m=json.load(open(f)); w,h=m["w"],m["h"]; P=m["pick"] or list(range(72)); A=np.fromfile(f[:-5]+".rgb",np.uint8).reshape(-1,h,w,3); tags=m.get("tags") or [m["kind"]]*len(P)
        for j,i in enumerate(P):
            a=A[j]; g=m["gt"][i]; q=None
            if g: 
                q=np.float32(g); 
                inside=((q[:,0]>-2)&(q[:,0]<w+2)&(q[:,1]>-2)&(q[:,1]<h+2)).all()
                if not inside: 
                    if m["kind"]=="made" : q=q
                    else: continue
            if h>w: a=np.ascontiguousarray(np.rot90(a,-1)); q=None if q is None else np.stack([h-q[:,1],q[:,0]],1)     # stored lying down; turned back when used
            X.append(cv2.resize(a,(240,135),interpolation=cv2.INTER_AREA)); Q.append(np.full((4,2),np.nan,np.float32) if q is None else q/[max(w,h),min(w,h)]); T.append(tags[j])
X=torch.tensor(np.stack(X),device=dev); Q=torch.tensor(np.stack(Q),dtype=torch.float32,device=dev); T=np.array(T); real=np.isin(T,["held-card-window","card-green-spine","yellow-book"]); n=len(X); rs=np.random.default_rng(0); val=rs.random(n)<.07
tr=np.where(~val&~(real&NOREAL))[0]; print("pictures",n,"train",len(tr),"real",real.sum(),flush=True)
def masks(q,h,w):   # soft inside mask and border from corners, on the output grid; q in pixels of it
    B=q.shape[0]; y,x=torch.meshgrid(torch.arange(h,device=dev)+.5,torch.arange(w,device=dev)+.5,indexing="ij"); bad=torch.isnan(q[:,0,0]); q=torch.nan_to_num(q,nan=0.); r=torch.roll(q,-1,1); d=r-q; l=d.norm(dim=2).clamp(min=1e-3); area=(q[:,:,0]*r[:,:,1]-r[:,:,0]*q[:,:,1]).sum(1); sg=torch.sign(area)[:,None,None,None]
    s=((d[:,:,0,None,None]*(y-q[:,:,1,None,None])-d[:,:,1,None,None]*(x-q[:,:,0,None,None]))/l[:,:,None,None])*sg; sd=s.min(1).values; m=(sd+.5).clamp(0,1); b=torch.exp(-(sd/1.0)**2); m[bad]=0; b[bad]=0; return m,b
def batch(ix,aug=True):
    x=X[ix].permute(0,3,1,2).float()/255; q=Q[ix].clone(); B=len(ix); tall=False
    # view: scale, turn, shift, a little perspective, mirror
    M=torch.eye(3,device=dev).repeat(B,1,1)
    if aug:
        a=torch.randn(B,device=dev)*.13; z=torch.empty(B,device=dev).uniform_(.72,1.12); fx=torch.where(torch.rand(B,device=dev)<.5,-1.,1.); fy=torch.where(torch.rand(B,device=dev)<.5,-1.,1.); r=240/135
        c,s=torch.cos(a),torch.sin(a); M[:,0,0]=c*z*fx; M[:,0,1]=-s*z/r*fx; M[:,1,0]=s*z*r*fy; M[:,1,1]=c*z*fy; M[:,:2,2]=torch.randn(B,2,device=dev)*torch.where(torch.rand(B,1,device=dev)<.22,.42,.1); M[:,2,:2]=torch.randn(B,2,device=dev)*.06
    # M: output (-1..1) -> input; corners go the other way
    h,w=S,L; y,xx=torch.meshgrid(torch.linspace(-1+1/h,1-1/h,h,device=dev),torch.linspace(-1+1/w,1-1/w,w,device=dev),indexing="ij"); p=torch.stack([xx,y,torch.ones_like(y)],2).view(1,-1,3)@M.transpose(1,2); g=(p[...,:2]/p[...,2:]).view(B,h,w,2); x=F.grid_sample(x,g,align_corners=False,padding_mode="border" if torch.rand(1).item()<.5 else "reflection")
    qq=torch.cat([q*2-1,torch.ones(B,4,1,device=dev)],2)@torch.linalg.inv(M).transpose(1,2); q=(qq[...,:2]/qq[...,2:]+1)/2
    if aug:
        x=x*torch.empty(B,1,1,1,device=dev).uniform_(.6,1.35)*torch.empty(B,3,1,1,device=dev).uniform_(.88,1.12)+torch.empty(B,1,1,1,device=dev).uniform_(-.08,.08); m=x.mean(1,keepdim=True); x=m+(x-m)*torch.empty(B,1,1,1,device=dev).uniform_(.4,1.4); x=x.clamp(0,1)**torch.empty(B,1,1,1,device=dev).uniform_(.75,1.3); x=x+torch.randn_like(x)*torch.empty(B,1,1,1,device=dev).uniform_(0,.05); x=x.clamp(0,1)
        if torch.rand(1).item()<.3: x=F.avg_pool2d(x,3,1,1)
        # something passing in front of a corner or an edge
        if torch.rand(1).item()<.35: cx,cy,rr=[torch.rand(B,1,1,device=dev) for _ in range(3)]; o=((xx+1)/2-cx)**2*3+((y+1)/2-cy)**2<(.04+.1*rr)**2; col=torch.rand(B,3,1,1,device=dev)*.8; x=torch.where(o[:,None],col,x)
    m,b=masks(q*torch.tensor([L/2,S/2],device=dev),S//2,L//2); 
    # a paper mostly out of the picture isn't one to lock on
    fr=((q[:,:,0]>-.02)&(q[:,:,0]<1.02)&(q[:,:,1]>-.02)&(q[:,:,1]<1.02)).sum(1); keep=torch.isnan(q[:,0,0])|(fr>=2); wgt=torch.where(keep,1.,0.)
    if tall: x,m,b=x.transpose(2,3),m.transpose(1,2),b.transpose(1,2)
    return x,m,b,wgt
net=Net((16,28,44,72,112)).to(dev); print("parameters",sum(p.numel() for p in net.parameters())); opt=torch.optim.AdamW(net.parameters(),3e-3,weight_decay=1e-2); scaler=torch.amp.GradScaler("cuda"); BS=96; steps=None; t0=time.time(); it=0; ema=None
def lossf(o,m,b,w):
    o=o.float(); p=torch.sigmoid(o[:,0]); bce=F.binary_cross_entropy_with_logits(o[:,0],m,reduction="none").mean((1,2)); dice=1-(2*(p*m).sum((1,2))+20)/(p.sum((1,2))+m.sum((1,2))+20); bb=F.binary_cross_entropy_with_logits(o[:,1],b,reduction="none",pos_weight=torch.tensor(4.,device=dev)).mean((1,2)); return ((bce+dice+.6*bb)*w).sum()/w.sum().clamp(min=1)
while time.time()-t0<mins*60:
    fr=(time.time()-t0)/(mins*60); lr=3e-3*min(1,it/200)*(.5*(1+np.cos(np.pi*fr))+.01); [g.update(lr=lr) for g in opt.param_groups]; ix=torch.tensor(rs.choice(tr,BS),device=dev); net.train()
    with torch.amp.autocast("cuda"): x,m,b,w=batch(ix); l=lossf(net(x),m,b,w)
    opt.zero_grad(); scaler.scale(l).backward(); scaler.unscale_(opt); torch.nn.utils.clip_grad_norm_(net.parameters(),2.); scaler.step(opt); scaler.update(); it+=1
    if it%400==0: print(it,f"{l.item():.3f}",f"{time.time()-t0:.0f}s",flush=True)
net.eval(); torch.save(net.state_dict(),out)
def test(name,I):
    if not len(I): return
    J=[];E=[]
    with torch.no_grad():
        for k in range(0,len(I),128): ix=torch.tensor(I[k:k+128],device=dev); x,m,b,w=batch(ix,False); p=torch.sigmoid(net(x)[:,0])>.5; m=m>.5; has=m.flatten(1).any(1); iou=(p&m).flatten(1).sum(1)/((p|m).flatten(1).sum(1)+1e-6); J+=iou[has&(w>0)].tolist(); E+=p.flatten(1).float().mean(1)[~has].tolist()
    J=np.array(J); E=np.array(E); print(f"{name:20} mask IoU mean {J.mean():.3f}  >0.9: {100*(J>.9).mean():.0f}%  >0.8: {100*(J>.8).mean():.0f}%  n={len(J)} | empty pictures wrongly marked {100*(E>.03).mean() if len(E) else 0:.0f}% of {len(E)}")
test("made (val)",np.where(val&~real)[0]); [test(k,np.where((T==k)&(val|NOREAL))[0]) for k in ("held-card-window","card-green-spine","yellow-book")]
