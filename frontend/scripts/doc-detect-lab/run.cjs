/* eslint-disable @typescript-eslint/no-require-imports */
// Plays clips through the lock and scores it (used by score.py). SETTLE=1: with the careful look before the cut;
// RES=320 SKIP=4: as a weak device sees it; NOEYE=1: without the eye.
const fs=require("fs"),path=require("path");const root=path.join(__dirname,'..','..');const [,,dir,part,only]=process.argv;const FIND=require(root+'/public/vendor/opencv/doc-finder.js'),LOCK=require(root+'/public/vendor/opencv/doc-lock.js');const [pi,pn]=part.split("/").map(Number);
const cv=require(path.join(root,"node_modules/@techstark/opencv-js/dist/opencv.js"));
const SKIP=+(process.env.SKIP||1);const RES=+(process.env.RES||480);function small(d,W,H){if(RES===480)return{width:W,height:H,data:new Uint8ClampedArray(d)};const s=RES/480,w=Math.round(W*s),h=Math.round(H*s),a=cv.matFromImageData({width:W,height:H,data:d}),b=new cv.Mat();cv.resize(a,b,new cv.Size(w,h),0,0,cv.INTER_AREA);const o={width:w,height:h,data:new Uint8ClampedArray(b.data)};a.delete();b.delete();return o;}
const make=()=>LOCK.create(cv);
const area=q=>{let s=0;for(let i=0;i<q.length;i++){const a=q[i],b=q[(i+1)%q.length];s+=a[0]*b[1]-b[0]*a[1];}return s/2;};
function clipP(P,A,B){const o=[];for(let i=0;i<P.length;i++){const p=P[i],q=P[(i+1)%P.length];const sp=(B[0]-A[0])*(p[1]-A[1])-(B[1]-A[1])*(p[0]-A[0]),sq=(B[0]-A[0])*(q[1]-A[1])-(B[1]-A[1])*(q[0]-A[0]);if(sp>=0)o.push(p);if((sp>=0)!==(sq>=0)){const t=sp/(sp-sq);o.push([p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t]);}}return o;}
const iou=(a,b)=>{if(area(a)<0)a=a.slice().reverse();if(area(b)<0)b=b.slice().reverse();let P=a;for(let i=0;i<4&&P.length;i++)P=clipP(P,b[i],b[(i+1)%4]);const n=P.length>2?Math.abs(area(P)):0;return n/(Math.abs(area(a))+Math.abs(area(b))-n);};
const cerr=(a,b)=>{let best=1e9;for(let r=0;r<4;r++)best=Math.min(best,Math.max(...a.map((p,i)=>Math.hypot(p[0]-b[(i+r)%4][0],p[1]-b[(i+r)%4][1]))));return best;};
const t=setInterval(()=>{if(!cv.Mat)return;clearInterval(t);
 if(!process.env.NOEYE)FIND.loadEye(cv,fs.readFileSync(root+'/public/vendor/opencv/doc-eye.onnx'));
 const files=fs.readdirSync(dir).filter(f=>f.endsWith(".json")&&(!only||new RegExp(only).test(f))).sort().filter((_,i)=>i%pn===pi);
 for(const f of files){const m=JSON.parse(fs.readFileSync(path.join(dir,f)));const raw=fs.readFileSync(path.join(dir,f.replace(".json",".rgb")));const W=m.w,H=m.h,n=W*H,N=raw.length/(n*3);
  const e=make(),d=new Uint8ClampedArray(n*4).fill(255);let good=0,wrong=0,none=0,vis=0,sw=0,prev=null,caps=[],qs=[],dbg=[],ms=[],jit=[],trace="";
  for(let i=0;i<N;i++){const o=i*n*3;for(let k=0;k<n;k++){d[k*4]=raw[o+k*3];d[k*4+1]=raw[o+k*3+1];d[k*4+2]=raw[o+k*3+2];}
   const now=i*110,a=performance.now();if(SKIP>1&&i%SKIP){qs.push(prev);dbg.push(0);trace+='.';continue;}const st=e.step(small(d,W,H),m.paper,now,true);ms.push(performance.now()-a);
   const q=st.ok&&st.corners?st.corners.map(p=>[p[0]*W,p[1]*H]):null,g=m.gt[i];
   const full=g&&g.every(p=>p[0]>=0&&p[1]>=0&&p[0]<=W&&p[1]<=H);
   let c=" ";if(q){const u=g?iou(q,g):0;c=u>=.9?"#":u>=.75?"+":"x";}else c=full?"-":".";
   if(full&&i>=m.still-2){vis++;if(c==="#")good++;else if(c==="x")wrong++;else if(c==="-")none++;}else if(q&&c==="x"&&!g)wrong+=0;
   if(q&&prev&&iou(q,prev)<.5)sw++; if(q&&prev&&g&&m.gt[i-1]&&c==="#"){jit.push(cerr(q.map((p,j)=>[p[0]-prev[j][0],p[1]-prev[j][1]]),g.map((p,j)=>[p[0]-m.gt[i-1][j][0],p[1]-m.gt[i-1][j][1]])));}
   prev=q;qs.push(q&&q.map(p=>p.map(Math.round)));dbg.push(st.dbg?[+st.dbg.sp.toFixed(1),+st.dbg.al.toFixed(2),+st.dbg.sh.toFixed(2),+(st.dbg.ev||0).toFixed(2)]:0);
   if(st.capture){if(process.env.SETTLE){st.capture.corners=FIND.settle(cv,{width:W,height:H,data:new Uint8ClampedArray(d)},st.capture.corners,m.paper).corners;}const cc=st.capture.corners.map(p=>[p[0]*W,p[1]*H]);caps.push({i,cut:!!st.capture.cut,err:g?cerr(cc,g):999});c=c==="#"?"C":"!";e.captured(true);}
   trace+=c;}
  const okc=caps.filter(c=>c.cut&&c.err<=8).length,bad=caps.filter(c=>c.cut&&c.err>12).length;
  console.log(JSON.stringify({f:f.replace(".json",""),kind:m.kind,exp:m.expected,caps,okc,bad,good:vis?good/vis:null,wrong:vis?wrong/vis:0,none:vis?none/vis:0,sw,jit:jit.length?jit.reduce((a,b)=>a+b)/jit.length:0,ms:ms.reduce((a,b)=>a+b)/ms.length,still:m.still,second:m.second,target:m.target,trace,qs:process.env.QS?qs:undefined,dbg:process.env.QS?dbg:undefined}));}
 process.exit(0)},20);
