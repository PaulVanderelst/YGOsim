import sys,os,shutil,glob,json,subprocess,collections,re
sys.path[:0]=['lab']; from names import db
C=db(); D=json.load(open('formats/card-dates.json'))['tcg']; LIM={int(m[1]):int(m[2]) for m in re.finditer(r"^(\d+)\s+(\d)",open('formats/personal.lflist.conf').read(),re.M)}
ALLOW=set(json.load(open('formats/formats.json'))['formats'][0]['allow'])
BY={}
for r in C.values():
    if (D.get(str(r[0]),'9999')<'2016-01-01' or r[1] in ALLOW) and not r[2]&0x4000 and r[1] not in BY: BY[r[1]]=r[0]
def P(t):   # "3 Name; 2 Name" -> Counter
    c=collections.Counter()
    for x in re.split(r'[;\n]',t):
        x=x.strip()
        if x: n,name=x.split(' ',1); c[name]+=int(n)
    return c
def check(m,e):
    for k,v in (m+e).items():
        assert k in BY,('unknown/illegal',k); assert v<=LIM.get(BY[k],3),('limit',k,v,LIM.get(BY[k]))
    n=sum(m.values()); assert 40<=n<=60 and sum(e.values())<=15,(n,sum(e.values()))
def write(path,m,e): open(path,'w').write('#main\n'+'\n'.join(str(BY[k]) for k,v in m.items() for _ in range(v))+'\n#extra\n'+'\n'.join(str(BY[k]) for k,v in e.items() for _ in range(v))+'\n!side\n')
def run(V,games=10,seed=1,net='/tmp/latest.bin',detail=False,tag=''):
    d='/tmp/nvd'+tag; shutil.rmtree(d,ignore_errors=True); os.makedirs(d)
    for f in glob.glob('decks/*'):
        if not os.path.basename(f).startswith('naturia-plants') and not f.endswith('.txt'): shutil.copy(f,d)
    for k,(m,e) in V.items(): check(m,e); write(f'{d}/zz-{k}.ydk',m,e)
    subprocess.run(['./learn','field','--in',net,'--decks',d,'--tests',','.join('zz-'+k for k in V),'--games',str(games),'--seed',str(seed),'--json',f'/tmp/nv{tag}.json'],check=True,capture_output=True,cwd='.')
    W=collections.defaultdict(lambda:[0,0]); opp=collections.defaultdict(dict); fs=collections.defaultdict(lambda:[0,0,0,0])
    for r in json.load(open(f'/tmp/nv{tag}.json')):
        k=r['a'][3:]; w=r['first'][0]+r['second'][0]; n=r['first'][1]+r['second'][1]; W[k][0]+=w; W[k][1]+=n; opp[k][r['b']]=w/n if n else None
        for i,x in enumerate((*r['first'],*r['second'])): fs[k][i]+=x
    out={k:(w/n,n) for k,(w,n) in W.items()}
    return (out,opp,fs) if detail else out
CUR=(P("3 Lonefire Blossom;2 Naturia Marron;2 Naturia Pumpkin;3 Naturia Cosmobeet;2 Naturia Vein;1 Naturia Sunflower;2 Naturia White Oak;1 Naturia Eggplant;1 Naturia Pineapple;2 Naturia Rosewhip;2 Supply Squad;2 Naturia Sacred Tree;1 Monster Reborn;1 Raigeki;1 Dark Hole;1 Twin Twisters;1 Forbidden Lance;3 Dimensional Prison;2 Mirror Force;2 Bottomless Trap Hole;2 Solemn Strike;1 Solemn Warning;1 Fiendish Chain;1 Torrential Tribute"),
 P("2 Naturia Beast;2 Naturia Barkion;1 Naturia Landoise;1 Naturia Leodrake;1 Black Rose Dragon;1 Stardust Dragon;1 Scrap Dragon;1 Trishula, Dragon of the Ice Barrier;1 Clear Wing Synchro Dragon;1 Goyo Guardian;1 Crimson Blader;1 Castel, the Skyblaster Musketeer;1 Abyss Dweller"))
XYZ=P("2 Naturia Beast;2 Naturia Barkion;1 Naturia Leodrake;1 Naturia Landoise;1 Goyo Guardian;1 Crimson Blader;1 Scrap Dragon;1 Clear Wing Synchro Dragon;1 Castel, the Skyblaster Musketeer;1 Abyss Dweller;1 Number 101: Silent Honor ARK;1 Daigusto Emeral;1 Dark Rebellion Xyz Dragon")
def ydk(f):
    m=collections.Counter(); z=None
    for l in open(f):
        l=l.strip()
        if l[:1] in '#!': z=l
        elif l.isdigit() and z=='#main': m[C[int(l)][1]]+=1
    return m
OTHER=ydk('decks/naturia.ydk')
def info(m):
    ov=sum((m&OTHER).values()); mon=[(k,v) for k,v in m.items() if C[BY[k]][2]&1]; n=sum(v for _,v in mon); nat=sum(v for k,v in mon if k.startswith('Naturia')); pl=sum(v for k,v in mon if C[BY[k]][6]==0x400); mo=sum(min(v,OTHER[k]) for k,v in mon)
    return f'shared {ov}/{sum(m.values())} (monsters {mo}) | monsters {n}, naturia {nat}, plants {pl}'
def show(V,games,seed):
    import time; t=time.time(); o,op,fs=run(V,games,seed,detail=True)
    for k,(w,n) in sorted(o.items(),key=lambda x:-x[1][0]): f=fs[k]; print(k.ljust(9),'%.1f%%'%(100*w),n,'1st %.0f 2nd %.0f'%(100*f[0]/f[1],100*f[2]/f[3]),info(V[k][0]))
    print(round(time.time()-t),'s'); return o,op
