"""PLATEAU の建築物 LOD2（外壁写真つき 3D Tiles、東京都中央区 2025年度）を取得する。約550MB。

使い方:  python3 tools/fetch_lod2.py <保存先フォルダ>
URL は PLATEAU のデータカタログ API（api.plateau.reearth.io/datacatalog/plateau-datasets）の
id「13102_bldg_lod2」のもの。
"""
import sys
os_dir=sys.argv[1]
import json,requests,os,concurrent.futures as cf
os.makedirs(os_dir+'/data',exist_ok=True);os.chdir(os_dir)
B="https://assets.cms.plateau.reearth.io/assets/09/83a3f6-6605-477c-84dc-a973008b5a27/13102_chuo-ku_pref_2025_citygml_1_op_bldg_3dtiles_13102_chuo-ku_lod2/"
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
with cf.ThreadPoolExecutor(6) as ex: n=sum(ex.map(get,us))
print('done',n)
