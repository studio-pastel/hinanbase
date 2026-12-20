"""PLATEAU の 道路 LOD3・都市設備 LOD3・単独木 LOD3（3D Tiles、東京都中央区 2025年度）を取得する。合計 約250MB。

使い方:  python3 tools/fetch_street.py <保存先フォルダ>
URL は PLATEAU のデータカタログ API（api.plateau.reearth.io/datacatalog/plateau-datasets）から、
次の id のものを引く。保存先に id と同じ名前のフォルダができる。
このあと:  node tools/build_street.mjs <保存先>/13102_tran_lod3 <保存先>/13102_frn_lod3 <保存先>/13102_veg_SolitaryVegetationObject_lod3 public/street
           node tools/glb_to_gltf.mjs public/street
"""
import sys,json,requests,os,concurrent.futures as cf
IDS=['13102_tran_lod3','13102_frn_lod3','13102_veg_SolitaryVegetationObject_lod3']
os.makedirs(sys.argv[1],exist_ok=True); ROOT=os.path.abspath(sys.argv[1])
cat=requests.get('https://api.plateau.reearth.io/datacatalog/plateau-datasets',timeout=300).json()['datasets']
URLS={d['id']:d['url'] for d in cat if d['id'] in IDS}
for k in IDS:
    os.chdir(ROOT)
    B=URLS[k].rsplit('/',1)[0]+'/'
    os.makedirs(k+'/data',exist_ok=True); os.chdir(k)
    open('tileset.json','wb').write(requests.get(B+'tileset.json',timeout=120).content)
    t=json.load(open('tileset.json'));us=[]
    def walk(n):
        c=n.get('content') or {}
        if c.get('uri'): us.append(c['uri'])
        for ch in n.get('children',[]): walk(ch)
    walk(t['root'])
    S=requests.Session()
    def get(u):
        if os.path.exists(u) and os.path.getsize(u)>0: return 0
        for i in range(4):
            try:
                r=S.get(B+u,timeout=120); r.raise_for_status(); open(u+'.tmp','wb').write(r.content); os.rename(u+'.tmp',u); return len(r.content)
            except Exception as e: err=e
        print('FAIL',u,err); return 0
    with cf.ThreadPoolExecutor(4) as ex: n=sum(ex.map(get,us))
    print(k,'done',n,len(us))
