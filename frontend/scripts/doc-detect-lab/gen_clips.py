"""Renders test clips: raw RGB frames + the target's true corners in every frame.
   python gen_clips.py <out folder> <seeds, e.g. 1,2,3> [scenes, e.g. papers,swap] [only so many frames of each]"""
import cv2, numpy as np, json, sys, os, gzip
OUT=sys.argv[1]; seeds=[int(x) for x in sys.argv[2].split(",")]; kinds=sys.argv[3].split(",") if len(sys.argv)>3 else None
FX=os.path.join(os.path.dirname(os.path.abspath(__file__)),"..","doc-detect-photos","")   # the real pictures (kept out of git)
os.makedirs(OUT,exist_ok=True)
N=72; S=2   # frames, supersampling
def rgba(n,w=480,h=270): return cv2.cvtColor(np.frombuffer(gzip.open(FX+n).read(),np.uint8).reshape(h,w,4),cv2.COLOR_RGBA2BGR)
def flat(im,q,w,h): return cv2.warpPerspective(im,cv2.getPerspectiveTransform(np.float32(q),np.float32([[0,0],[w,0],[w,h],[0,h]])),(w,h),flags=cv2.INTER_CUBIC)
book_im=rgba("yellow-book.rgba.gz",292,480)
k=1
BOOK=flat(book_im,[[104*k,122*k],[242*k,154*k],[224*k,367*k],[37*k,329*k]],420,600)
held=rgba("held-card-window.rgba.gz"); f=1
CARD=flat(held,[[224*f,84*f],[331*f,88*f],[336*f,242*f],[222*f,243*f]],420,600)
CARD[430:600,0:170]=cv2.GaussianBlur(np.full((170,170,3),(235,235,235),np.uint8),(5,5),0)
CARD2=flat(rgba("card-green-spine.rgba.gz"),[[265,67],[363,72],[362,244],[258,240]],420,600)
CARD2=cv2.rotate(CARD2,cv2.ROTATE_180)
ROOMS=[rgba("held-card-window.bg.rgba.gz"),rgba("card-green-spine.bg.rgba.gz")]
m=np.zeros(book_im.shape[:2],np.uint8); cv2.fillPoly(m,[np.int32([[98*k,114*k],[250*k,148*k],[232*k,376*k],[28*k,336*k]])],255)
BED=cv2.inpaint(book_im,m,5,cv2.INPAINT_TELEA)
def text(im,r,x0,y0,x1,y1,step,ink,dens=.8):
    for y in range(int(y0),int(y1),step):
        x=x0
        while x<x1-10:
            w=r.integers(8,45)
            if r.random()<dens: cv2.line(im,(int(x),y+int(r.integers(-1,2))),(int(min(x+w,x1)),y+int(r.integers(-1,2))),ink,int(r.integers(1,4)))
            x+=w+r.integers(5,14)
def form(r):
    w,h=420,int(420*r.uniform(1.3,1.5)); im=np.full((h,w,3),int(r.integers(225,250)),np.uint8); ink=(60,50,45) if r.random()<.6 else (120,60,40)
    if r.random()<.5: cv2.rectangle(im,(22,18),(w-22,70),ink,-1)
    else: text(im,r,90,25,330,70,20,ink,1)
    top=int(r.integers(90,140)); rows=int(r.integers(8,16)); ys=np.linspace(top,h-60,rows)
    for y in ys: cv2.line(im,(25,int(y)),(w-25,int(y)),ink,2)
    for x in np.linspace(25,w-25,int(r.integers(3,6))): cv2.line(im,(int(x),top),(int(x),h-60),ink,2)
    text(im,r,35,top+14,w-35,h-65,int((h-60-top)/(rows-1)),(150,70,40),.55); text(im,r,30,h-40,250,h-15,16,ink); return im
def receipt(r):
    w=260; h=int(w*r.uniform(1.9,2.7)); im=np.full((h,w,3),int(r.integers(215,245)),np.uint8); text(im,r,60,22,200,70,18,(70,70,70),1); text(im,r,22,95,w-22,h-60,20,(95,95,95),.75); return im
def tint(im,r):
    c=[(120,235,245),(190,190,250),(170,235,190),(245,215,170)][r.integers(4)]; return (im.astype(float)*np.array(c)/255).astype(np.uint8)
def letter(r):
    w,h=420,590; im=np.full((h,w,3),int(r.integers(228,250)),np.uint8); text(im,r,45,60,w-45,int(h*r.uniform(.4,.85)),24,(70,60,60),.85); return im
def target(r,kind=None):
    t=kind or r.choice(["form","form","form","receipt","book","card","card2","tint","letter"])
    im={"form":lambda:form(r),"receipt":lambda:receipt(r),"book":lambda:BOOK.copy(),"card":lambda:CARD.copy(),"card2":lambda:CARD2.copy(),"tint":lambda:tint(form(r) if r.random()<.5 else receipt(r),r),"letter":lambda:letter(r)}[t]()
    return t,im
# --- world: a big canvas the camera looks at
def bg(r,W,H,name=None):
    t=name or r.choice(["wood","check","bed","plain","dark","marble","newspaper"])
    y,x=np.mgrid[0:H,0:W].astype(np.float32)
    if t=="wood":
        n=cv2.resize(r.normal(0,1,(H//4,8)).astype(np.float32),(W,H),interpolation=cv2.INTER_CUBIC); v=np.sin(y/9+n*3)*10+n*9; b=np.array([r.integers(45,90),r.integers(80,125),r.integers(120,175)]); im=b+v[...,None]
        for yy in range(0,H,int(r.integers(150,260))): im[yy:yy+3]*=.6
    elif t=="check":
        s=int(r.integers(26,60)); c=((x//s+y//s)%2); a=r.integers(60,230,3); b=r.integers(60,230,3); im=np.where(c[...,None]>0,a,b).astype(np.float32); 
        for _ in range(26): cv2.circle(im,(int(r.integers(W)),int(r.integers(H))),int(r.integers(12,40)),[float(v) for v in r.integers(30,220,3)],-1)
    elif t=="bed": im=cv2.resize(BED,(W,H),interpolation=cv2.INTER_CUBIC).astype(np.float32)
    elif t=="plain": im=np.ones((H,W,3),np.float32)*r.integers(70,200,3)
    elif t=="dark": im=np.ones((H,W,3),np.float32)*r.integers(20,60,3)
    elif t=="marble":
        n=cv2.resize(r.normal(0,1,(24,24)).astype(np.float32),(W,H),interpolation=cv2.INTER_CUBIC); im=np.ones((H,W,3),np.float32)*r.integers(150,205)+(np.abs(np.sin(n*4))*30)[...,None]
    else:
        im=np.full((H,W,3),190,np.uint8)
        for cx in range(20,W,190): text(im,r,cx,10,cx+165,H,11,(90,90,90),.9)
        im=im.astype(np.float32)
    return np.clip(im+r.normal(0,3,im.shape),0,255).astype(np.uint8),t
def paste(world,mask,im,cx,cy,w,ang,r,shadow=True,persp=0.0,al=None):
    h=w*im.shape[0]/im.shape[1]; c,s=np.cos(ang),np.sin(ang)
    q=np.float32([[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]]); q+=r.uniform(-1,1,(4,2))*persp*w; q=q@np.float32([[c,s],[-s,c]])+[cx,cy]
    M=cv2.getPerspectiveTransform(np.float32([[0,0],[im.shape[1],0],[im.shape[1],im.shape[0]],[0,im.shape[0]]]),q.astype(np.float32))
    H,W=world.shape[:2]; a=cv2.warpPerspective(np.full(im.shape[:2],255,np.uint8) if al is None else al,M,(W,H),flags=cv2.INTER_AREA)
    if shadow:
        sh=cv2.GaussianBlur(np.roll(a,(int(6),int(5)),(0,1)),(0,0),7).astype(np.float32)/255*.35; world[:]=(world*(1-sh[...,None])).astype(np.uint8)
    p=cv2.warpPerspective(im,M,(W,H),flags=cv2.INTER_LINEAR); A=(a.astype(np.float32)/255)[...,None]; world[:]=(world*(1-A)+p*A).astype(np.uint8)
    if mask is not None: mask[a>127]=0
    return q
PAPERY=True
def thing(r,world,cx,cy,sz):
    t=r.choice(["phone","pen","cable","cup","keys","note","box","coins","ruler","cards"] if PAPERY else ["phone","pen","cable","cup","keys","coins","ruler","pen"]); 
    if t=="phone": im=np.full((400,200,3),r.integers(10,45),np.uint8); cv2.rectangle(im,(10,14),(190,386),[int(v) for v in r.integers(20,120,3)],-1); paste(world,None,im,cx,cy,sz*.42,r.uniform(0,3),r)
    elif t=="pen": a=r.uniform(0,3.1); d=np.array([np.cos(a),np.sin(a)])*sz*.6; cv2.line(world,(int(cx-d[0]),int(cy-d[1])),(int(cx+d[0]),int(cy+d[1])),[int(v) for v in r.integers(0,255,3)],int(r.integers(8,14)),cv2.LINE_AA)
    elif t=="cable":
        p=np.cumsum(r.normal(0,sz*.16,(9,2)),0)+[cx,cy]; tt=np.linspace(0,8,90); xs=np.interp(tt,range(9),p[:,0]); ys=np.interp(tt,range(9),p[:,1]); cv2.polylines(world,[np.int32(np.stack([xs,ys],1))],False,[int(v) for v in r.integers(10,90,3)],6,cv2.LINE_AA)
    elif t=="cup": cv2.circle(world,(int(cx),int(cy)),int(sz*.28),[int(v) for v in r.integers(120,250,3)],-1,cv2.LINE_AA); cv2.circle(world,(int(cx),int(cy)),int(sz*.23),(30,50,80),-1,cv2.LINE_AA)
    elif t=="keys":
        im=np.full((180,480,3),40,np.uint8)
        for i in range(12):
            for j in range(4): cv2.rectangle(im,(8+i*39,8+j*42),(40+i*39,42+j*42),(75,75,78),-1)
        paste(world,None,im,cx,cy,sz*1.3,r.uniform(-.6,.6),r)
    elif t=="note": paste(world,None,tint(np.full((120,120,3),245,np.uint8),r),cx,cy,sz*.45,r.uniform(0,1.5),r)
    elif t=="box": im=np.ones((200,280,3),np.uint8)*r.integers(30,220,3).astype(np.uint8); cv2.rectangle(im,(20,20),(260,180),[int(v) for v in r.integers(0,255,3)],8); paste(world,None,im,cx,cy,sz*.8,r.uniform(0,3),r)
    elif t=="coins": 
        for _ in range(5): cv2.circle(world,(int(cx+r.normal(0,sz*.2)),int(cy+r.normal(0,sz*.2))),int(sz*.07),(90,160,190),-1,cv2.LINE_AA)
    elif t=="ruler":
        im=np.full((40,400,3),(170,220,235),np.uint8); [cv2.line(im,(i,0),(i,14),(40,40,40),1) for i in range(0,400,10)]; paste(world,None,im,cx,cy,sz*1.3,r.uniform(0,3),r)
    else: paste(world,None,cv2.resize([CARD,CARD2,BOOK][r.integers(3)],(210,300)),cx,cy,sz*.4,r.uniform(0,3),r)
def hand(im,p,d,sz,r,tone):
    """Fingers coming from direction d and ending at p."""
    d=np.array(d)/np.hypot(*d); n=np.array([-d[1],d[0]])
    for i,o in enumerate([-1.1,-.35,.4,1.1]):
        a=np.array(p)+n*o*sz*.42; L=sz*(1.0+.15*(i%2)); cv2.line(im,tuple(int(v) for v in a-d*0),tuple(int(v) for v in a+d*L),tone,int(sz*.36),cv2.LINE_AA)
    cv2.circle(im,tuple(int(v) for v in np.array(p)+d*sz*1.6),int(sz*1.0),tone,-1,cv2.LINE_AA)
def ou(r,n,sd,k=.12):
    x=np.zeros(n); v=0
    for i in range(1,n): v=v*.8+r.normal(0,sd*.35)-k*x[i-1]*.3; x[i]=x[i-1]+v
    return x
ONLY=None
def clip(kind,seed):
    global N; N=94 if kind=='swap' else 88 if kind[:4]=='held' else 72
    r=np.random.default_rng(seed*1009+sum(map(ord,kind))); tall=r.random()<.55 and kind not in("held","heldwalk"); W,H=(270,480) if tall else (480,270); w2,h2=W*S,H*S
    D=int(max(w2,h2)*1.75); meta={"kind":kind,"seed":seed,"w":W,"h":H,"events":[]}
    frames=np.zeros((N,H,W,3),np.uint8); gt=[None]*N; tone=[int(v) for v in [(70,105,150),(110,150,200),(50,75,110)][r.integers(3)]]
    small=min(w2,h2)
    def world_of(tt,tim,big=True,clut=None,name=None):
        w,bn=bg(r,D,D,name); c=D/2; asp=tim.shape[0]/tim.shape[1]
        tw=min(small*r.uniform(.52,.68), (max(w2,h2) if tall else h2)*.80/asp); 
        if not tall: tw=min(tw,h2*.82/asp)
        rad=tw*np.hypot(1,asp)/2; n=int(r.integers(9,18)) if clut is None else clut
        for _ in range(n):
            a=r.uniform(0,6.28); d=r.uniform(.35,2.0)*rad; thing(r,w,c+np.cos(a)*d,c+np.sin(a)*d,small*r.uniform(.25,.5))
        return w,bn,c,tw,asp,rad
    def cam(shift,rot,zoom,tilt):
        """world -> picture"""
        c=D/2; A=np.array([[zoom*np.cos(rot),-zoom*np.sin(rot),0],[zoom*np.sin(rot),zoom*np.cos(rot),0],[0,0,1.]])
        P=np.array([[1,0,0],[0,1,0],[tilt[0]/small,tilt[1]/small,1]]); return np.array([[1,0,w2/2+shift[0]],[0,1,h2/2+shift[1]],[0,0,1.]])@P@A@np.array([[1,0,-c],[0,1,-c],[0,0,1.]])
    amp=r.uniform(.5,1.6)*S; tr=[ou(r,N,amp),ou(r,N,amp),ou(r,N,.0016),ou(r,N,.0016)]; tilt=r.uniform(-.13,.13,2); rot0=r.uniform(-.28,.28)
    light=1+ou(r,N,.012); noise=r.uniform(3,9); base=r.uniform(.72,1.12)
    grad=np.linspace(r.uniform(.72,1),r.uniform(.85,1.1),w2)[None,:,None]*np.linspace(r.uniform(.8,1),r.uniform(.85,1.1),h2)[:,None,None]
    start=int(r.integers(6,14)); off=np.array([r.choice([-1,1])*w2*r.uniform(.25,.6),r.choice([-1,1])*h2*r.uniform(.15,.5)])
    ease=lambda i: 0 if i>=start else (1-max(0,i-(start-8))/8)**2 if kind[:4]=='held' else (1-i/start)**2
    if kind[:4]=='held': start=int(r.integers(22,30))
    layers=[]
    tt,tim=target(r); expected=1; still=start
    if kind=="nopaper": globals()["PAPERY"]=False; expected=0; w,bn,c,tw,asp,rad=world_of(tt,tim,clut=22); q0=None; layers=[(0,w,None)]
    elif kind in("held","heldwalk"): pass
    else:
        w,bn,c,tw,asp,rad=world_of(tt,tim)
        if kind in("papers","overlap"):
            for _ in range(int(r.integers(3,6))):
                _,p=target(r); a=r.uniform(0,6.28); d=rad*(r.uniform(.75,1.15) if kind=="overlap" else r.uniform(1.25,1.8)); paste(w,None,p,c+np.cos(a)*d,c+np.sin(a)*d,tw*r.uniform(.5,.8),r.uniform(0,6.28),r,persp=.02)
        if r.random()<.4: paste(w,None,np.ones((300,420,3),np.uint8)*r.integers(10,70,3).astype(np.uint8),c+r.normal(0,rad*.2),c+r.normal(0,rad*.2),tw*r.uniform(1.4,1.9),r.uniform(-.5,.5),r)
        empty=w.copy(); q0=paste(w,None,tim,c,c,tw,0,r,persp=.008)
        if kind=="covered":
            for _ in range(2):
                e=r.integers(4); p=q0[e]*(1-(u:=r.uniform(.25,.75)))+q0[(e+1)%4]*u; a=r.uniform(0,3.1); d=np.array([np.cos(a),np.sin(a)])*tw*.35; cv2.line(w,tuple(int(v) for v in p-d),tuple(int(v) for v in p+d),[int(v) for v in r.integers(0,120,3)],int(r.integers(9,18)),cv2.LINE_AA)
        layers=[(0,w,q0)]
        if kind=="swap":
            t2=r.choice([x for x in("form","book","card","tint","letter") if x!=tt]); _,tim2=target(r,t2); w3=empty.copy(); a2=tim2.shape[0]/tim2.shape[1]; q2=paste(w3,None,tim2,c+r.normal(0,8),c+r.normal(0,8),min(tw,tw*asp/a2),r.uniform(-.1,.1),r,persp=.008); layers=[(0,w,q0),(42,empty,None),(50,w3,q2)]; expected=2; meta["second"]=50
    if kind in("held","heldwalk"):
        room=cv2.resize(ROOMS[r.integers(2)],(w2,h2),interpolation=cv2.INTER_CUBIC); tw=min(small*r.uniform(.42,.58),h2*.8*tim.shape[1]/tim.shape[0]); asp=tim.shape[0]/tim.shape[1]; c0=np.array([w2*r.uniform(.4,.62),h2*r.uniform(.47,.53)]); side=int(r.integers(4)); hu=r.uniform(.3,.7)
    walk=r.uniform(-.2,.2)
    pick=sorted(np.random.default_rng(seed).choice(np.arange(3,N),ONLY,replace=False).tolist()) if ONLY else None
    for i in range(N):
        if pick and i not in pick: continue
        e=ease(i); sh=off*e; jit=r.normal(0,.35*S,2)
        if kind=="moving" :   # keeps panning, stops at 34
            stop=34; still=stop; m=max(0,(stop-i)/stop); sh=np.array([np.sin(i*.23)*w2*.11,np.cos(i*.19)*h2*.09])*min(1,m*3)
        q=None
        if kind in("held","heldwalk"):
            im=room.copy()
            if kind=="heldwalk": x=int(w2*(-.2+1.4*((i*1.0/26+walk)%1.3))); cv2.ellipse(im,(x,int(h2*.75)),(int(w2*.09),int(h2*.55)),0,0,360,(60,50,75),-1,cv2.LINE_AA); cv2.circle(im,(x,int(h2*.2)),int(h2*.12),tone,-1,cv2.LINE_AA)
            sh=np.array([0,h2*1.1])*e; a=rot0*.5+tr[2][i]*3; p=c0+sh+[tr[0][i]*1.4,tr[1][i]*1.4]+jit
            if e<.98: q=paste(im,None,tim,p[0],p[1],tw*(1+tr[3][i]),a,np.random.default_rng(seed),shadow=False,persp=.02); mid=q[side]*(1-hu)+q[(side+1)%4]*hu; out=mid-q.mean(0); hand(im,mid-out*.12,out+[0,abs(out).sum()*.4],tw*.2,r,tone)
            blur=np.hypot(*(off*0+sh-np.array([0,h2*1.1])*ease(i+1)))
        else:
            wl,q0i=[(w_,q_) for s_,w_,q_ in layers if s_<=i][-1]; zoom=1+tr[3][i]+.12*e; M=cam(sh+[tr[0][i]+jit[0],tr[1][i]+jit[1]],rot0+tr[2][i]+.15*e,zoom,tilt); im=cv2.warpPerspective(wl,M,(w2,h2),flags=cv2.INTER_LINEAR,borderMode=cv2.BORDER_REFLECT)
            if q0i is not None: q=cv2.perspectiveTransform(np.float32([q0i]),M)[0]
            blur=np.hypot(*(off*(ease(i)-ease(i+1))))
        if kind=="hand" and 20<=i<=29:   # a hand sweeps across it
            u=(i-20)/9; hand(im,(w2*(1.05-1.0*u),h2*.5),(1,.5),small*.17,r,tone)
        if kind=="swap" and (41<=i<=43 or 49<=i<=51): hand(im,(w2*.5,h2*.5),(.6,1),small*.2,r,tone)
        if blur>4: L=int(min(blur*.35,26)); K=np.zeros((L|1,L|1),np.float32); K[(L|1)//2]=1; K=cv2.warpAffine(K,cv2.getRotationMatrix2D(((L|1)/2-.5,(L|1)/2-.5),float(np.degrees(np.arctan2(-off[1],off[0]))) if kind not in("held","heldwalk") else 90,1),K.shape); im=cv2.filter2D(im,-1,K/max(K.sum(),1e-3))
        if i<start+2 and r.random()<.7: im=cv2.GaussianBlur(im,(0,0),r.uniform(.8,2.6))
        fl=1 if kind!="flicker" else r.uniform(.82,1.12); sm=cv2.resize(im.astype(np.float32)*grad*base*light[i]*fl,(W,H),interpolation=cv2.INTER_AREA)
        frames[i]=np.clip(sm+r.normal(0,noise,sm.shape),0,255).astype(np.uint8)[...,::-1]
        if q is not None: gt[i]=(q/S).round(2).tolist()
    globals()["PAPERY"]=True; n=f"{kind}_{seed}"; (frames[pick] if pick else frames).tofile(f"{OUT}/{n}.rgb"); meta['pick']=pick; meta.update(expected=expected,still=still,target=str(tt),gt=gt,paper="diesel" if tt=="receipt" or (tt=="tint") else "other"); json.dump(meta,open(f"{OUT}/{n}.json","w"))
    return frames
if __name__=="__main__":
    if len(sys.argv)>4: ONLY=int(sys.argv[4])
    K=["clutter","papers","overlap","covered","hand","swap","moving","held","heldwalk","flicker","nopaper"]
    for s in seeds:
        for k_ in (kinds or K): clip(k_,s)
