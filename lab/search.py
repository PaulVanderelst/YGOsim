import sys,random,time,json; sys.path[:0]=['lab']; from nv import *
rng=random.Random(int(sys.argv[2]) if len(sys.argv)>2 else 5); END=time.time()+60*float(sys.argv[1])
MON=["Naturia White Oak","Naturia Cosmobeet","Naturia Strawberry","Naturia Guardian","Naturia Marron","Naturia Pumpkin","Naturia Rosewhip","Naturia Vein","Naturia Horneedle","Naturia Sunflower","Naturia Ragweed","Naturia Tulip","Naturia Hydrangea","Naturia Bamboo Shoot","Naturia Beetle","Naturia Spiderfang","Naturia Eggplant","Naturia Fruitfly","Naturia Rock","Naturia Stag Beetle","Naturia Butterfly","Lonefire Blossom","Botanical Lion","Tytannial, Princess of Camellias","Talaya, Princess of Cherry Blossoms","Traptrix Dionaea","Traptrix Nepenthes","Traptrix Myrmeleo","Traptrix Atrax","Dandylion","Spore","Glow-Up Bulb","Cactus Bouncer","Cactus Fighter","Koa'ki Meiru Gravirose","Sylvan Bladefender","Evilswarm Mandragora","Gigantic Cephalotus","Hedge Guard","Copy Plant","Gigaplant","Puppet Plant"]
ST=["Dimensional Prison","Mirror Force","Storming Mirror Force","Blazing Mirror Force","Solemn Strike","Solemn Warning","Solemn Judgment","Bottomless Trap Hole","Traptrix Trap Hole Nightmare","Time-Space Trap Hole","Void Trap Hole","Torrential Tribute","Fiendish Chain","Compulsory Evacuation Device","Call of the Haunted","Monster Reborn","Raigeki","Dark Hole","Supply Squad","Miracle Fertilizer","Super Solar Nutrient","Naturia Sacred Tree","Mark of the Rose","Wall of Thorns","Pollinosis","Twin Twisters","Mystical Space Typhoon","Forbidden Lance","Book of Moon","Pot of Duality","Upstart Goblin","Foolish Burial","Exterio's Fang","Fragrance Storm","Black Garden","Skill Drain","Karma Cut","Breakthrough Skill","Trap Stun","Enemy Controller"]
MON=[x for x in MON if x in BY]; ST=[x for x in ST if x in BY]; print(len(MON),len(ST),flush=True)
isM=lambda k:C[BY[k]][2]&1
def ok(m):
    if sum(m.values())!=40 or any(v>LIM.get(BY[k],3) for k,v in m.items()): return 0
    mon=[(k,v) for k,v in m.items() if isM(k)]; n=sum(v for _,v in mon); nat=sum(v for k,v in mon if k.startswith('Naturia')); pn=sum(v for k,v in mon if k.startswith('Naturia') and C[BY[k]][6]==0x400); pl=sum(v for k,v in mon if C[BY[k]][6]==0x400)
    return 17<=n<=26 and nat>n/2 and pn>=.7*nat and pl>=.75*n and m['Traptrix Myrmeleo']<=1 and sum((m&OTHER).values())<=20
def mutate(m):
    for _ in range(200):
        q=m.copy()
        for _ in range(rng.choice([1,1,2])):
            o=rng.choice(list(q.elements())); n=min(q[o],rng.choice([1,1,2,3])); q[o]-=n; q=+q
            pool=(MON if isM(o) else ST) if rng.random()<.85 else MON+ST
            i=rng.choice(pool); q[i]+=n
        if ok(q) and q!=m: return q
T1="2 Dimensional Prison;2 Mirror Force;2 Bottomless Trap Hole;1 Traptrix Trap Hole Nightmare;1 Time-Space Trap Hole;1 Torrential Tribute;2 Solemn Strike;1 Solemn Warning;1 Fiendish Chain;1 Compulsory Evacuation Device;1 Monster Reborn;1 Raigeki;1 Dark Hole;1 Supply Squad"
O="3 Naturia White Oak;3 Naturia Cosmobeet;3 Lonefire Blossom;"
try: inc=collections.Counter(json.load(open('lab/best5.json'))['m'])
except Exception: inc=P(O+"2 Traptrix Dionaea;2 Traptrix Nepenthes;1 Traptrix Myrmeleo;3 Naturia Strawberry;2 Naturia Pumpkin;2 Naturia Marron;1 Naturia Rosewhip")+P(T1)
START={5:inc,6:P(O+"3 Botanical Lion;1 Traptrix Dionaea;1 Traptrix Nepenthes;1 Traptrix Myrmeleo;2 Naturia Horneedle;2 Naturia Pumpkin;2 Naturia Marron;1 Naturia Hydrangea")+P(T1)}
inc=START[int(sys.argv[2])]; assert ok(inc); seed=rng.randrange(1000,9999); base=[0,0]; r=0
while time.time()<END:
    r+=1; s=seed+r; cs={}
    while len(cs)<7:
        q=mutate(inc); cs.setdefault(json.dumps(sorted(q.items())),q)
    V={'inc':(inc,XYZ),**{f'c{i}':(q,XYZ) for i,q in enumerate(cs.values())}}
    o=run(V,10,s,tag='s'); top=sorted((k for k in V if k!='inc' and o[k][0]>o['inc'][0]),key=lambda k:-o[k][0])[:3]
    line=f"r{r} inc {100*o['inc'][0]:.1f} best {[round(100*o[k][0],1) for k in top]}"
    if top:
        p=run({k:V[k] for k in ['inc']+top},20,s+50000,tag='s'); g=lambda k:(o[k][0]+2*p[k][0])/3
        b=max(top,key=g); line+=f" | {100*g(b):.1f} vs {100*g('inc'):.1f}"
        if g(b)>g('inc')+.007:
            n=V[b][0]; line+=' NEW -'+str(dict(inc-n))+' +'+str(dict(n-inc)); inc=n; json.dump({'m':dict(inc),'score':g(b)},open('/tmp/best.json','w'))
    print(line,flush=True)
print(dict(inc)); print(info(inc))
