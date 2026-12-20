"""東京都の津波浸水分布（10mメッシュ、最大浸水深）を、アプリの升目（12m）に合わせる。

使い方:  python3 tools/build_tsunami.py <CSV のあるフォルダ> <出力フォルダ(public/data)>

入力（東京都オープンデータ「津波浸水分布（令和4年度首都直下型地震等による東京の被害想定結果）」、
東京都総務局、CC BY 4.0。https://www.opendata.metro.tokyo.lg.jp/soumu/ から取得）:
  2_kubu_nannkaitorafu_zenn5casesaidaichi_sinnsuisinn.csv  区部・南海トラフ巨大地震（全5ケースの最大）
  2_kubu_taisyoukanntoujisinn_sinnsuisinn.csv              区部・大正関東地震

出力: depth_tsunami.json（升目ごとの cm。65535 は「このデータに浸水の升目がない」）
  - 2つの想定の大きいほうを入れる。
  - 元データには浸水する升目だけが載っている。載っていない升目を 0m とは書かない。
  - 川・運河の水面の上の升目は入れない（水面の形は water.json。粗いので岸の近くは残る）。
"""
import csv
import json
import sys
from pathlib import Path

from shapely.geometry import Point, Polygon
from shapely.ops import unary_union
from shapely.prepared import prep

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
FILES = ["2_kubu_nannkaitorafu_zenn5casesaidaichi_sinnsuisinn.csv", "2_kubu_taisyoukanntoujisinn_sinnsuisinn.csv"]
NO = 65535

meta = json.loads((OUT / "meta.json").read_text())
o, g = meta["origin"], meta["grid"]
polys = []
for w in json.loads((OUT / "water.json").read_text()):
    pts = list(zip(w["p"][0::2], w["p"][1::2]))
    if len(pts) >= 3:
        polys.append(Polygon(pts).buffer(0))
water = prep(unary_union(polys))

grid = [NO] * (g["nx"] * g["ny"])
used = 0
for f in FILES:
    with open(SRC / f, encoding="cp932") as fh:
        rows = csv.reader(fh)
        next(rows)
        for r in rows:
            try:
                lon, lat, d = float(r[2]), float(r[3]), float(r[4])
            except (ValueError, IndexError):
                continue
            x = (lon - o["lon"]) * o["mx"]
            y = (lat - o["lat"]) * o["my"]
            i = round((x - g["x0"]) / g["size"])
            j = round((y - g["y0"]) / g["size"])
            if i < 0 or j < 0 or i >= g["nx"] or j >= g["ny"] or d <= 0:
                continue
            if water.contains(Point(x, y)):
                continue
            k = j * g["nx"] + i
            cm = min(65000, round(d * 100))
            if grid[k] == NO or cm > grid[k]:
                grid[k] = cm
            used += 1

(OUT / "depth_tsunami.json").write_text(json.dumps(grid, separators=(",", ":")))
wet = [v for v in grid if v != NO]
print(f"使った升目 {used}、アプリの升目で値あり {len(wet)}、最大 {max(wet) / 100:.2f}m")
