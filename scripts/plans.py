import json,sys,glob,math,collections
R=[json.loads(l) for f in glob.glob(sys.argv[1]+'.*') for l in open(f) if l.endswith('}\n')]
R=[r for r in R if r['n']>0]
def m(x):
    if not x: return '  -'
    a=sum(x)/len(x); s=math.sqrt(sum((v-a)**2 for v in x)/max(1,len(x)-1)/len(x)); return '%+.2f +/- %.2f (%d)'%(100*a,196*s,len(x))
def show(t,r): print('%-52s whole plan %s | first turn only %s | second turn adds %s'%(t,m([x['plan']-x['normal'] for x in r]),m([x['first']-x['normal'] for x in r]),m([x['plan']-x['first'] for x in r])))
print(len(R),'positions,',len({r['game'] for r in R}),'duels; normal play wins %.1f%%'%(100*sum(r['normal'] for r in R)/len(R)),'identical results',sum(r['plan']==r['normal'] for r in R))
show('all',R)
for d in (0.0001,.1,.2,.3): show('plan looked better by >= %d points in the check'%round(100*d),[r for r in R if r['check']-r['check_normal']>=d])
show('not better in the check',[r for r in R if r['check']<=r['check_normal']])
for a,b in ((0,.1),(.1,.3),(.3,1.1)): show('least likely choice %.0f-%.0f%%'%(100*a,100*min(b,1)),[r for r in R if a<=r['low']<b])
for a,b in ((1,2),(3,5),(6,12)): show('turn %d-%d'%(a,b),[r for r in R if a<=r['turn']<=b])
s2=[r for r in R if r['steps2']]
print('scouted promise (check) %s; steps done: first turn %.0f%%, second turn %.0f%%'%(m([r['check']-r['check_normal'] for r in R]),100*sum(r['done1'] for r in R)/sum(r['steps1'] for r in R),100*sum(max(0,r['done']-r['done1']) for r in s2)/max(1,sum(r['steps2'] for r in s2))))
