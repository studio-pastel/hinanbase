"""町丁目の一覧に、番（街区）ごとの位置を足して towns.json を作る。

使い方:  python3 tools/build_towns.py <入力フォルダ> <出力フォルダ>
入力: addresses.parquet（Overture Maps の住所。fetch_overture.py と同じ読み方で取得）、
      towns_base.json（Geolonia 住所データから作った {n, x, y} の一覧）
番の位置は街区の代表点で、号（建物ごと）の位置はこのデータにはない。
"""
import json, re, sys, math
import pyarrow.parquet as pq
from shapely import wkb

src, out = sys.argv[1], sys.argv[2]
meta = json.load(open(f"{out}/meta.json"))
o = meta["origin"]
towns = json.load(open(f"{src}/towns_base.json"))
by = {t["n"]: t for t in towns}
for t in towns:
    t["b"] = []
miss = set()
for r in pq.read_table(f"{src}/addresses.parquet").to_pylist():
    lv = [x["value"] for x in r["address_levels"]]
    if len(lv) < 2 or lv[1] != "中央区" or not r["number"]:
        continue
    t = by.get(r["street"])
    if not t:
        miss.add(r["street"])
        continue
    p = wkb.loads(r["geometry"])
    t["b"].append([r["number"], round((p.x - o["lon"]) * o["mx"]), round((p.y - o["lat"]) * o["my"])])
key = lambda b: [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", b[0]) if x]
for t in towns:
    t["b"].sort(key=lambda b: (int(re.match(r"\d+", b[0]).group()) if re.match(r"\d+", b[0]) else 1e9, b[0]))
json.dump(towns, open(f"{out}/towns.json", "w"), ensure_ascii=False, separators=(",", ":"))
print("towns", len(towns), "blocks", sum(len(t["b"]) for t in towns), "no blocks:", [t["n"] for t in towns if not t["b"]], "unmatched:", sorted(miss))
