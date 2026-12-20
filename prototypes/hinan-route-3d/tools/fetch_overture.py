"""Overture Maps から対象範囲の道路(segment)と水域(water)だけを取り出す。

使い方:  python3 tools/fetch_overture.py <出力フォルダ>
ファイル全体は落とさず、HTTP の範囲指定で必要な行グループだけを読む。
"""
import io,re,sys,requests,pyarrow as pa,pyarrow.parquet as pq
S=requests.Session()
H="https://overturemaps-us-west-2.s3.amazonaws.com"
class R(io.RawIOBase):
    def __init__(s,u):
        s.u=u;s.p=0;s.n=int(S.head(u).headers['Content-Length']);s.cache={}
    def readable(s):return True
    def seekable(s):return True
    def tell(s):return s.p
    def seek(s,o,w=0):
        s.p=o if w==0 else (s.p+o if w==1 else s.n+o);return s.p
    def readinto(s,b):
        d=s.read(len(b));b[:len(d)]=d;return len(d)
    def read(s,n=-1):
        if n<0:n=s.n-s.p
        if n==0 or s.p>=s.n:return b''
        r=S.get(s.u,headers={'Range':f'bytes={s.p}-{min(s.n,s.p+n)-1}'});r.raise_for_status()
        s.p+=len(r.content);return r.content
def ls(prefix):
    x=S.get(H+"/",params={'list-type':2,'prefix':prefix}).text
    return re.findall(r"<Key>([^<]+parquet)</Key>",x)
def fetch(prefix,bb,out,cols=None):
    tabs=[]
    for k in ls(prefix):
        f=pq.ParquetFile(io.BufferedReader(R(H+"/"+k),buffer_size=1<<20))
        md=f.metadata;names=[md.schema.column(i).path for i in range(md.num_columns)]
        ix={n:names.index('bbox.'+n) for n in('xmin','xmax','ymin','ymax')}
        rgs=[]
        for g in range(md.num_row_groups):
            rg=md.row_group(g);st={n:rg.column(i).statistics for n,i in ix.items()}
            if st['xmin'].min<bb[2] and st['xmax'].max>bb[0] and st['ymin'].min<bb[3] and st['ymax'].max>bb[1]: rgs.append(g)
        if not rgs: continue
        print(k,len(rgs),'/',md.num_row_groups,flush=True)
        t=f.read_row_groups(rgs,columns=cols)
        b=t.column('bbox').combine_chunks()
        import pyarrow.compute as pc
        m=pc.and_(pc.and_(pc.less(pc.struct_field(b,'xmin'),bb[2]),pc.greater(pc.struct_field(b,'xmax'),bb[0])),pc.and_(pc.less(pc.struct_field(b,'ymin'),bb[3]),pc.greater(pc.struct_field(b,'ymax'),bb[1])))
        tabs.append(t.filter(m))
    t=pa.concat_tables(tabs,promote_options='default');pq.write_table(t,out);print(out,t.num_rows)
bb=(139.752,35.641,139.797,35.702)  # 中央区とその周辺
out=sys.argv[1]
rel="release/2026-12-16.0"
fetch(f"{rel}/theme=transportation/type=segment/",bb,f"{out}/segments.parquet")
fetch(f"{rel}/theme=base/type=water/",bb,f"{out}/water.parquet")
fetch(f"{rel}/theme=addresses/type=address/",bb,f"{out}/addresses.parquet")
fetch(f"{rel}/theme=base/type=infrastructure/",bb,f"{out}/infra.parquet")
