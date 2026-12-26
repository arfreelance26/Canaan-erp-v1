"""Single pictures for training, as varied and imperfect as real ones.
   python gen_pictures.py <out folder> <seed> <count>"""
import sys,os,json,glob,numpy as np,cv2
_keep=(sys.argv[1],int(sys.argv[2]),int(sys.argv[3])); HERE=os.path.dirname(os.path.abspath(__file__)); sys.argv=["g",_keep[0],"0"]; __file__=os.path.join(HERE,"gen_clips.py"); exec(open(__file__,encoding="utf-8").read().split('if __name__==')[0])
OUT,seed,cnt=_keep
WP=[p for p in glob.glob("C:/Windows/Web/**/*.jpg",recursive=True)]; _c={}
def wall(r):
    p=WP[r.integers(len(WP))]
    if p not in _c:
        im=cv2.imdecode(np.fromfile(p,np.uint8),1); s=1100/max(im.shape[:2]); _c[p]=cv2.resize(im,None,fx=min(1,s),fy=min(1,s),interpolation=cv2.INTER_AREA)
    return _c[p]
def crop(r,w,h):
    im=wall(r); H,W=im.shape[:2]; z=r.uniform(.3,1); cw=int(min(W,W*z)); ch=int(min(H,cw*h/w)); cw=int(ch*w/h) if ch*w/h<W else cw; x=r.integers(0,max(1,W-cw)); y=r.integers(0,max(1,H-ch)); return cv2.resize(im[y:y+ch,x:x+cw],(w,h),interpolation=cv2.INTER_AREA)
def flowers(im,r,k):
    h,w=im.shape[:2]; col=r.integers(0,230,(4,3)); corner=r.permutation(4)[:k]
    for c in corner:
        cx,cy=(0,w)[c%2],(0,h)[c//2]
        for _ in range(int(r.integers(8,22))): cv2.ellipse(im,(int(cx+r.normal(0,w*.13)),int(cy+r.normal(0,h*.1))),(int(r.integers(8,34)),int(r.integers(5,20))),r.uniform(0,180),0,360,[int(v) for v in col[r.integers(4)]],-1,cv2.LINE_AA)
def design(r):
    t=r.random()
    if t<.2: im=[BOOK,CARD,CARD2][r.integers(3)].copy(); n="real"
    else:
        im=[form,form,receipt,letter,letter][r.integers(5)](r); n="page"
        if r.random()<.25: im=tint(im,r)
        elif r.random()<.12: im=(im.astype(float)*r.uniform(.35,1,3)).astype(np.uint8)
    h,w=im.shape[:2]
    if n=="page":
        if r.random()<.3: x0,y0=int(w*r.uniform(0,.4)),int(h*r.uniform(0,.6)); pw,ph=int(w*r.uniform(.3,1-x0/w)),int(h*r.uniform(.12,.4)); ph=min(ph,h-y0); im[y0:y0+ph,x0:x0+pw]=crop(r,pw,ph)
        if r.random()<.3: flowers(im,r,int(r.integers(1,5)))
        if r.random()<.25: m=int(r.integers(8,30)); cv2.rectangle(im,(m,m),(w-m,h-m),[int(v) for v in r.integers(0,160,3)],int(r.integers(1,7)))
    if r.random()<.28:   # a band along a side: spine, header, footer
        s=r.integers(4); d=r.uniform(.05,.22); c=[int(v) for v in r.integers(20,235,3)]; a=im
        if s==0: a[:, :int(w*d)]=c
        elif s==1: a[:, int(w*(1-d)):]=c
        elif s==2: a[:int(h*d)]=c
        else: a[int(h*(1-d)):]=c
        if r.random()<.35: im=cv2.copyMakeBorder(im,*[int(r.integers(3,14))]*4,cv2.BORDER_CONSTANT,value=(238,240,240))
    if r.random()<.35:   # folds, waves: soft shading
        g=cv2.resize(r.normal(0,1,(int(r.integers(2,6)),int(r.integers(2,5)))).astype(np.float32),(im.shape[1],im.shape[0]),interpolation=cv2.INTER_CUBIC); im=np.clip(im*(1+.1*g[...,None]),0,255).astype(np.uint8)
    return n,im
def camera(im,r):
    f=im.astype(np.float32); h,w=f.shape[:2]
    if r.random()<.3: cx,cy,s=r.uniform(0,w),r.uniform(0,h),r.uniform(.12,.5)*max(w,h); y,x=np.mgrid[0:h,0:w]; f+= (np.exp(-((x-cx)**2+(y-cy)**2)/(2*s*s))*r.uniform(40,190))[...,None]
    g=np.linspace(r.uniform(.55,1.1),r.uniform(.55,1.1),w)[None,:,None]*np.linspace(r.uniform(.7,1.1),r.uniform(.7,1.1),h)[:,None,None]; f*=g*r.uniform(.6,1.25)*r.uniform(.9,1.1,3); f=255*np.clip(f/255,0,1)**r.uniform(.7,1.35)
    if r.random()<.3: m=f.mean(2,keepdims=True); f=m+(f-m)*r.uniform(.45,1.3)
    if r.random()<.7: f=cv2.GaussianBlur(f,(0,0),r.uniform(.3,1.7))
    f=np.clip(f+r.normal(0,r.uniform(1,11),f.shape),0,255).astype(np.uint8)
    if r.random()<.6: f=cv2.imdecode(cv2.imencode(".jpg",f,[1,int(r.integers(30,95))])[1],1)
    return f
def person(out,r,cx,cy,sz):
    """Someone behind the paper: shoulders, neck, head, hair, clothes with folds or a pattern."""
    h,w=out.shape[:2]; tone=np.array([(70,105,150),(100,140,190),(45,65,95),(60,85,120)][r.integers(4)])*r.uniform(.7,1.15); lay=out.copy(); hx=cx+r.normal(0,sz*.5); hy=cy-sz*r.uniform(.1,1.0); hr=sz*r.uniform(.33,.6)
    cl=r.integers(15,240,3).astype(float); bodyw=hr*r.uniform(2.2,3.2); top=hy+hr*1.25
    pts=np.int32([[hx-bodyw,h+20],[hx-bodyw*.95,top+hr*.7],[hx-hr*.5,top],[hx+hr*.5,top],[hx+bodyw*.95,top+hr*.7],[hx+bodyw,h+20]]); m=np.zeros((h,w),np.uint8); cv2.fillPoly(m,[pts],255,cv2.LINE_AA); g=cv2.resize(r.normal(0,1,(5,6)).astype(np.float32),(w,h),interpolation=cv2.INTER_CUBIC); tex=cl[None,None]*(1+.16*g[...,None])
    if r.random()<.35: y,x=np.mgrid[0:h,0:w]; k=int(r.integers(9,26)); tex=np.where((((x+y//3)//k+(y-x//4)//k)%2)[...,None]>0,tex,tex*r.uniform(.4,.8))
    if r.random()<.3: arm=np.zeros((h,w),np.uint8); cv2.line(arm,(int(hx-bodyw*.8),int(top+hr)),(int(hx-bodyw*.9),h),255,int(hr*.7)); cv2.line(arm,(int(hx+bodyw*.8),int(top+hr)),(int(hx+bodyw*.9),h),255,int(hr*.7)); tex=np.where((arm>0)[...,None],tone[None,None]*(1+.12*g[...,None]),tex)
    a=(m/255.)[...,None]; out[:]=np.clip(out*(1-a)+tex*a,0,255).astype(np.uint8); cv2.rectangle(out,(int(hx-hr*.33),int(hy)),(int(hx+hr*.33),int(top+hr*.2)),[int(v*.85) for v in tone],-1)
    cv2.ellipse(out,(int(hx),int(hy-hr*.15)),(int(hr*.86),int(hr*1.12)),0,0,360,(18,18,22),-1,cv2.LINE_AA); cv2.ellipse(out,(int(hx),int(hy+hr*.12)),(int(hr*.72),int(hr*.95)),0,0,360,[int(v) for v in tone],-1,cv2.LINE_AA)
    for sx in (-1,1): cv2.ellipse(out,(int(hx+sx*hr*.3),int(hy)),(int(hr*.13),int(hr*.07)),0,0,360,(235,235,235),-1); cv2.circle(out,(int(hx+sx*hr*.3),int(hy)),max(1,int(hr*.06)),(20,20,20),-1); cv2.line(out,(int(hx+sx*hr*.15),int(hy-hr*.2)),(int(hx+sx*hr*.5),int(hy-hr*.22)),(20,20,25),max(1,int(hr*.07)))
    cv2.line(out,(int(hx-hr*.2),int(hy+hr*.55)),(int(hx+hr*.2),int(hy+hr*.55)),[int(v*.6) for v in tone],max(1,int(hr*.08))); sh=cv2.GaussianBlur(out,(0,0),1.2); out[:]=sh; return tone
REAL=[]
for n,g in (("held-card-window",0),("card-green-spine",1),("yellow-book",2)):
    m=json.load(open(FX+n+".json")); im=rgba(n+".rgba.gz",m["width"],m["height"]); REAL.append((im,np.float32([[x*m["width"],y*m["height"]] for x,y in m["corners"]]),n))
def one(i):
    r=np.random.default_rng(seed*100003+i); tall=r.random()<.5; W,H=(270,480) if tall else (480,270); s=1.6; w2,h2=int(W*s),int(H*s); tag="made"
    if r.random()<.16:   # a real picture, seen a little differently
        im,q,tag=REAL[r.integers(3)]; h0,w0=im.shape[:2]; tall=h0>w0; W,H=(270,480) if tall else (480,270); w2,h2=int(W*s),int(H*s); c=q.mean(0); z=max(w2/w0,h2/h0)*r.uniform(1.0,1.5); a=r.normal(0,.12); R=np.array([[np.cos(a),-np.sin(a)],[np.sin(a),np.cos(a)]])*z; t=np.array([w2/2,h2/2])+r.normal(0,.09,2)*[w2,h2]-R@(c+r.normal(0,.03,2)*[w0,h0])*1
        M=np.vstack([np.hstack([R,t[:,None]]),[r.normal(0,1.2e-4),r.normal(0,1.2e-4),1]]); 
        if r.random()<.5: M=M@np.array([[-1,0,w0],[0,1,0],[0,0,1.]]); q=q
        out=cv2.warpPerspective(im,M,(w2,h2),flags=cv2.INTER_AREA,borderMode=cv2.BORDER_REFLECT); g=cv2.perspectiveTransform(q[None].astype(np.float32),M)[0]; d=np.cross(g[1]-g[0],g[2]-g[1]); g=g if d>0 else g[[1,0,3,2]]; target=g
    else:
        k=r.random(); out=crop(r,w2,h2) if k<.4 else cv2.resize(ROOMS[r.integers(2)],(w2,h2)) if k<.5 else bg(r,w2,h2)[0].copy(); out=np.ascontiguousarray(out); small=min(w2,h2)
        for _ in range(int(r.integers(0,12))): thing(r,out,r.uniform(0,w2),r.uniform(0,h2),small*r.uniform(.2,.55))
        who=r.random()<.38; n,tim=design(r); asp=tim.shape[0]/tim.shape[1]; tw=min(small*r.uniform(.38,.9),h2*r.uniform(.5,.93)/asp); cx,cy=w2*(.5+r.normal(0,.07)),h2*(.5+r.normal(0,.05)); rad=tw*np.hypot(1,asp)/2; ang=r.normal(0,.16)
        for _ in range(int(r.integers(0,5)) if r.random()<.65 else 0):
            _,p=design(r); a=r.uniform(0,6.28); d=rad*r.uniform(.75,1.7); paste(out,None,p,cx+np.cos(a)*d,cy+np.sin(a)*d,tw*r.uniform(.35,.85),r.uniform(0,6.28),r,persp=.03)
        if r.random()<.25: paste(out,None,np.ones((300,420,3),np.uint8)*r.integers(5,235,3).astype(np.uint8),cx+r.normal(0,rad*.25),cy+r.normal(0,rad*.25),tw*r.uniform(1.2,2),r.uniform(-.6,.6),r)
        ptone=person(out,r,cx,cy,small*r.uniform(.45,.8)) if who else None
        target=None
        if r.random()>.09: target=paste(out,None,tim,cx,cy,tw,ang,r,shadow=(not who) and r.random()<.6,persp=.035)
        else: tag="none"
        tone=[int(v) for v in ptone] if who else [int(v) for v in np.array([(70,105,150),(110,150,200),(50,75,110)][r.integers(3)])*r.uniform(.6,1.1)]
        if target is not None:
            for _ in range(int(r.integers(1,3)) if r.random()<(.9 if who else .5) else 0):
                e=r.integers(4); u=r.uniform(-.02,1.02); p=target[e]*(1-u)+target[(e+1)%4]*u; o=p-[cx,cy]; hand(out,p-o*r.uniform(.02,.2),o+r.normal(0,tw*.2,2),tw*r.uniform(.12,.24),r,tone)
            if r.random()<.2: a=r.uniform(0,3.1); p=target[r.integers(4)]; d=np.array([np.cos(a),np.sin(a)])*tw*.4; cv2.line(out,tuple(int(v) for v in p-d),tuple(int(v) for v in p+d),[int(v) for v in r.integers(0,255,3)],int(r.integers(5,14)),cv2.LINE_AA)
    im=camera(cv2.resize(out,(W,H),interpolation=cv2.INTER_AREA),r); return im[...,::-1],(None if target is None else (np.array(target)/s).round(2).tolist()),tag
if __name__=="__main__":
    fr={}; meta={}
    for i in range(cnt):
        im,g,tag=one(i); k="t" if im.shape[0]>im.shape[1] else "w"; fr.setdefault(k,[]).append(im); meta.setdefault(k,[]).append((g,tag))
    for k in fr:
        n=f"{OUT}/s{seed}{k}"; np.stack(fr[k]).astype(np.uint8).tofile(n+".rgb"); h,w=fr[k][0].shape[:2]; json.dump({"kind":"made","seed":seed,"w":w,"h":h,"pick":list(range(len(fr[k]))),"gt":[m[0] for m in meta[k]],"tags":[m[1] for m in meta[k]],"paper":"other","expected":0,"still":0},open(n+".json","w"))
