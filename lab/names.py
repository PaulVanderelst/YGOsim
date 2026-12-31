import sqlite3,glob,sys,collections
def db():
    c={}
    for f in sorted(glob.glob('vendor/cdb/*.cdb')):
        q=sqlite3.connect(f)
        for r in q.execute('select d.id,t.name,d.type,d.level,d.atk,d.def,d.race,d.attribute,t.desc,d.ot,d.alias,d.setcode from datas d join texts t on d.id=t.id'): c.setdefault(r[0],r)
    return c
if __name__=='__main__':
    c=db(); sec=None; cnt=collections.OrderedDict()
    for l in open(sys.argv[1]):
        l=l.strip()
        if l.startswith(('#','!')): sec=l; 
        elif l.isdigit(): cnt[(sec,int(l))]=cnt.get((sec,int(l)),0)+1
    for (s,i),n in cnt.items(): r=c.get(i); print(s,n,i,r and (r[1],r[3]&255,r[4],r[5]))
