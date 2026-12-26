"""python score.py <folder of clips> [name filter] [-v]"""
import os,json,sys,subprocess,collections
d=sys.argv[1]; only=next((a for a in sys.argv[2:] if a[0]!="-"),""); verbose="-v" in sys.argv; P=9
if only=="-v": only=""
ps=[subprocess.Popen(["node",os.path.join(os.path.dirname(os.path.abspath(__file__)),"run.cjs"),d,f"{i}/{P}"]+([only] if only else []),stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True) for i in range(P)]
rows=[]; 
for p in ps:
    o,e=p.communicate(); rows+=[json.loads(l) for l in o.splitlines() if l.startswith("{")]
    if e.strip(): print(e[-600:])
by=collections.defaultdict(list); [by[r["kind"]].append(r) for r in rows]
def perfect(r): return len(r["caps"])==r["exp"] and r["okc"]==r["exp"]
print(f"{'scene':9} {'perfect':>8} {'missed':>6} {'extra':>5} {'badcut':>6} {'whole':>5} | {'on target':>9} {'wrong':>6} {'none':>5} {'jumps':>5} {'jitter':>6} {'ms':>4} {'wait s':>6}")
def line(n,L):
    c=lambda f: sum(f(r) for r in L); v=[r for r in L if r["good"] is not None]; w=[(r["caps"][0]["i"]-r["still"])*.11 for r in L if r["exp"] and r["caps"]]
    print(f"{n:9} {c(perfect):>4}/{len(L):<3} {c(lambda r:max(0,r['exp']-len(r['caps']))):>6} {c(lambda r:max(0,len(r['caps'])-r['exp'])):>5} {c(lambda r:r['bad']):>6} {c(lambda r:sum(not x['cut'] for x in r['caps'])):>5} | {100*sum(r['good'] for r in v)/max(1,len(v)):>8.0f}% {100*sum(r['wrong'] for r in v)/max(1,len(v)):>5.0f}% {100*sum(r['none'] for r in v)/max(1,len(v)):>4.0f}% {c(lambda r:r['sw']):>5} {sum(r['jit'] for r in L)/len(L):>6.2f} {sum(r['ms'] for r in L)/len(L):>4.0f} {sum(w)/max(1,len(w)):>6.1f}")
for k in sorted(by): line(k,by[k])
line("ALL",rows)
if verbose:
    for r in sorted(rows,key=lambda r:r["f"]):
        if not perfect(r): print(f"{r['f']:12} {r['target']:8} {r['trace']} {[(x['i'],'cut' if x['cut'] else 'whole',round(x['err'],1)) for x in r['caps']]}")
