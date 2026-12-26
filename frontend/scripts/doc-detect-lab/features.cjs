/* eslint-disable @typescript-eslint/no-require-imports */
// What the judge learns from: node features.cjs <folder> <part/parts> <out>
const fs=require("fs"),path=require("path");const root=path.join(__dirname,'..','..');const [,,dir,part,out]=process.argv;const [pi,pn]=part.split("/").map(Number);const cv=require(root+"/node_modules/@techstark/opencv-js/dist/opencv.js");const PR=require(root+"/public/vendor/opencv/doc-finder.js");
const err=(a,b)=>{let m=1e9;for(let r=0;r<4;r++)m=Math.min(m,Math.max(...a.map((p,i)=>Math.hypot(p[0]-b[(i+r)%4][0],p[1]-b[(i+r)%4][1]))));return m;};
const t=setInterval(()=>{if(!cv.Mat)return;clearInterval(t);PR.loadEye(cv,fs.readFileSync(root+'/public/vendor/opencv/doc-eye.onnx'));const o=fs.openSync(out+"."+pi,"w");const files=fs.readdirSync(dir).filter(f=>f.endsWith(".json")).sort().filter((_,i)=>i%pn===pi);
for(const fl of files){const m=JSON.parse(fs.readFileSync(path.join(dir,fl)));const raw=fs.readFileSync(path.join(dir,fl.replace(".json",".rgb")));const W=m.w,H=m.h,n=W*H;const pick=m.pick||[...Array(raw.length/(n*3)).keys()].filter(i=>i%9==4);
 pick.forEach((i,ix)=>{const d=new Uint8ClampedArray(n*4).fill(255),b=(m.pick?ix:i)*n*3;for(let k=0;k<n;k++){d[k*4]=raw[b+k*3];d[k*4+1]=raw[b+k*3+1];d[k*4+2]=raw[b+k*3+2];}
  const g=m.gt[i],f=PR.look(cv,{width:W,height:H,data:d});let c=PR.propose(cv,f,m.paper,[],true);const found=g&&c.some(x=>x.why!=='edge'&&err(x.q,g)<=6);if(g&&!found)for(const q of [g,PR.refine(f,g)]){const j=PR.fit(f,q,m.paper);if(j)c.push(PR.judge(f,j));}c=c.filter(x=>x.why!=="edge"&&x.why!=="small");
  // near-duplicates thinned; the true outline always in
  const keep=[];for(const x of c){if(keep.length>=60)break;if(keep.some(y=>PR.near(y.q,x.q)<2.5))continue;keep.push(x);}
  if(g){const bestTrue=c.map(x=>[err(x.q,g),x]).sort((a,b)=>a[0]-b[0])[0];if(bestTrue&&bestTrue[0]<=6&&!keep.includes(bestTrue[1]))keep.push(bestTrue[1]);}
  fs.writeSync(o,JSON.stringify({f:fl,kind:m.kind,tag:m.tags?m.tags[ix]:"",i,found:!!found,vis:!!g&&g.every(p=>p[0]>=0&&p[1]>=0&&p[0]<=W&&p[1]<=H),x:keep.map(x=>PR.features(f,x).map(v=>+v.toFixed(3))),y:keep.map(x=>g?+err(x.q,g).toFixed(1):999),s:keep.map(x=>+x.score.toFixed(3))})+"\n");PR.done(f);});}
fs.closeSync(o);process.exit(0)},20);
