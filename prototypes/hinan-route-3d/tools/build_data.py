"""公開データからアプリ同梱用のデータ(public/data/)を作る。

使い方:  python3 tools/build_data.py <入力フォルダ> <出力フォルダ>

入力フォルダに必要なもの（取得方法は README の「データの作り直し」）:
  buildings.parquet   PLATEAU 建築物（plateau-bridge の配布物）
  segments.parquet    Overture Maps transportation/segment（対象範囲）
  water.parquet       Overture Maps base/water（対象範囲）
  shelters_raw.json   国土地理院 指定緊急避難場所データ（対象範囲）

欠損値は埋めない。浸水深が無い建物・道路は null のまま出力する。
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
from scipy.spatial import cKDTree
from shapely import wkb
from shapely.geometry import Polygon
from shapely.ops import unary_union

SRC = Path(sys.argv[1])
OUT = Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

# 対象範囲（中央区とその周辺）
BBOX = (139.755, 35.6445, 139.7945, 35.699)
LON0 = (BBOX[0] + BBOX[2]) / 2
LAT0 = (BBOX[1] + BBOX[3]) / 2
MX = 111320.0 * math.cos(math.radians(LAT0))
MY = 110940.0
GRID = 12.0  # 浸水深グリッドの1マス(m)
REACH = 40.0  # 建物の浸水深を道路・グリッドに写すときの最大距離(m)


def to_xy(lon, lat):
    return (lon - LON0) * MX, (lat - LAT0) * MY




def read(name, cols):
    """parquet を行のタプルで返す（geometry は WKB）"""
    t = pq.read_table(SRC / name, columns=cols).to_pylist()
    return [tuple(r[c] for c in cols) for r in t]


# ---------------------------------------------------------------- 建物
USAGE = {"residential": 1, "commercial": 2, "educational": 3, "public": 4, "industrial": 5}
FIRE = {"耐火": 1, "準耐火": 2, "準耐火造": 2, "その他": 3, "不明": 0}

# 2025年版の想定浸水深（tools/extract_risk2025.py の出力）。あれば浸水深はこちらだけを使う
RISK25 = None
if (SRC / "risk2025.json").exists():
    RISK25 = json.loads((SRC / "risk2025.json").read_text())["buildings"]
n_no25 = 0

rows = read("buildings.parquet", ["gml_id", "geometry", "height", "height_source", "storeysAboveGround", "usage",
                                  "buildingDisasterRiskAttribute", "buildingDetailAttribute"])

buildings = []
pts, flood_v, surge_v = [], [], []
river_names = {}
for gid, g, h, hsrc, st, usage, risk, detail in rows:
    # 配布物の geometry は立体の各面を平面に落としたもの。重ね合わせて外形にする
    geom = wkb.loads(bytes(g))
    parts = [q.buffer(0) for q in (geom.geoms if geom.geom_type == "MultiPolygon" else [geom]) if q.area > 0]
    geom = unary_union(parts) if parts else geom
    polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]
    flood = surge = None
    river = None
    if RISK25 is not None:
        # 版を混ぜない。2025年版に無い建物は null（未確認）のまま
        r25 = RISK25.get(gid)
        if r25 is None:
            n_no25 += 1
        else:
            flood, river, surge = r25["flood"], r25["river"], r25["surge"]
        risk = None
    for r in json.loads(risk) if risk else []:
        d = r.get("depth")
        if d is None:
            continue
        if r["type"] == "uro:RiverFloodingRiskAttribute":
            if flood is None or d > flood:
                flood, river = d, r.get("description")
        elif r["type"] == "uro:HighTideRiskAttribute":
            if surge is None or d > surge:
                surge = d
    if river:
        river_names[river] = river_names.get(river, 0) + 1
    fire = 0
    for r in json.loads(detail) if detail else []:
        fire = FIRE.get(r.get("fireproofStructureType"), 0)
    for p in polys:
        if p.geom_type != "Polygon" or p.is_empty:
            continue
        ring = [to_xy(x, y) for x, y in p.exterior.coords]
        sp = Polygon(ring).simplify(0.4)
        if sp.is_empty or sp.geom_type != "Polygon" or sp.area < 4:
            continue
        if not sp.exterior.is_ccw:
            sp = Polygon(list(sp.exterior.coords)[::-1])
        c = list(sp.exterior.coords)[:-1]
        flat = []
        for x, y in c:
            flat += [round(x * 10), round(y * 10)]
        buildings.append(
            [
                round(h * 10) if h is not None and hsrc != "footprint_fallback" else None,
                None if flood is None else round(flood * 100),
                None if surge is None else round(surge * 100),
                st if st and st > 0 else None,
                USAGE.get(usage, 0),
                fire,
                flat,
            ]
        )
        for x, y in c:
            pts.append((x, y))
            flood_v.append(np.nan if flood is None else flood)
            surge_v.append(np.nan if surge is None else surge)

pts = np.array(pts)
flood_v = np.array(flood_v)
surge_v = np.array(surge_v)
tree = cKDTree(pts)
if RISK25 is not None:
    print("2025年版の浸水深を使用。2025年版に無い建物（浸水深は null）", n_no25)
print("建物", len(buildings), "浸水深あり(洪水)", sum(1 for b in buildings if b[1] is not None),
      "(高潮)", sum(1 for b in buildings if b[2] is not None))


def depth_at(xy, values):
    """近くの建物の想定浸水深の平均。近くに値を持つ建物が無ければ NaN（埋めない）。"""
    xy = np.atleast_2d(xy)
    out = np.full(len(xy), np.nan)
    for i, idx in enumerate(tree.query_ball_point(xy, REACH)):
        if not idx:
            continue
        v = values[idx]
        v = v[~np.isnan(v)]
        if len(v):
            out[i] = float(v.mean())
    return out


# ---------------------------------------------------------------- 浸水深グリッド
x0, y0 = to_xy(BBOX[0], BBOX[1])
x1, y1 = to_xy(BBOX[2], BBOX[3])
nx = int((x1 - x0) / GRID) + 1
ny = int((y1 - y0) / GRID) + 1
gx, gy = np.meshgrid(x0 + np.arange(nx) * GRID, y0 + np.arange(ny) * GRID)
gxy = np.column_stack([gx.ravel(), gy.ravel()])
for name, vals in (("flood", flood_v), ("surge", surge_v)):
    d = depth_at(gxy, vals)
    a = np.where(np.isnan(d), 65535, np.clip(np.round(np.nan_to_num(d) * 100), 0, 65000)).astype("<u2")
    (OUT / f"depth_{name}.json").write_text(json.dumps(a.tolist(), separators=(",", ":")))
    print("グリッド", name, nx, ny, "値あり", int((a != 65535).sum()))

# ---------------------------------------------------------------- 交差点の名前
# 信号機に付いている名前（交差点名）。同じ名前で近いものは1か所にまとめる。無ければ空のまま
signals = []
if (SRC / "infra.parquet").exists():
    groups = []
    for cls, names, g in read("infra.parquet", ["class", "names", "geometry"]):
        nm = (names or {}).get("primary")
        if cls != "traffic_signals" or not nm:
            continue
        pt = wkb.loads(bytes(g))
        if pt.geom_type != "Point":
            continue
        x, y = to_xy(pt.x, pt.y)
        for grp in groups:
            if grp[0] == nm and math.hypot(grp[1] / grp[3] - x, grp[2] / grp[3] - y) < 70:
                grp[1] += x; grp[2] += y; grp[3] += 1
                break
        else:
            groups.append([nm, x, y, 1])
    signals = [[round(gx_ / k, 1), round(gy_ / k, 1), nm] for nm, gx_, gy_, k in groups]
    print("名前のある交差点", len(signals))

# ---------------------------------------------------------------- 駅・橋・川の名前（地図に重ねる文字）
# 名前の付いているものだけ。同じ名前で近いものは1か所にまとめる
from shapely.geometry import box as _box

_clip = _box(*BBOX)


def _merge(items, gap):
    groups = []
    for nm, x, y in items:
        for grp in groups:
            if grp[0] == nm and math.hypot(grp[1] / grp[3] - x, grp[2] / grp[3] - y) < gap:
                grp[1] += x; grp[2] += y; grp[3] += 1
                break
        else:
            groups.append([nm, x, y, 1])
    return [[round(gx_ / k, 1), round(gy_ / k, 1), nm] for nm, gx_, gy_, k in groups]


def _clean(nm):
    nm = (nm or "").split(" (")[0].split("〈")[0].strip()
    return nm if nm and ";" not in nm and len(nm) <= 12 else None


stations, bridges, waters = [], [], []
if (SRC / "infra.parquet").exists():
    st_raw, br_raw = [], []
    for cls, names, g in read("infra.parquet", ["class", "names", "geometry"]):
        nm = _clean((names or {}).get("primary"))
        if not nm:
            continue
        geom = wkb.loads(bytes(g))
        if not geom.intersects(_clip):
            continue
        c = geom.intersection(_clip).centroid if geom.geom_type != "Point" else geom
        if c.is_empty:
            continue
        x, y = to_xy(c.x, c.y)
        if cls in ("subway_station", "railway_station"):
            st_raw.append((nm if nm.endswith("駅") else nm + "駅", x, y))
        elif cls == "bridge" and nm.endswith("橋") and not nm.endswith("歩道橋"):
            br_raw.append((nm, x, y))
    stations = _merge(st_raw, 450)
    bridges = _merge(br_raw, 300)
if (SRC / "water.parquet").exists():
    wt_raw = []
    for sub, names, g in read("water.parquet", ["subtype", "names", "geometry"]):
        nm = _clean((names or {}).get("primary"))
        if not nm or sub not in ("river", "canal"):
            continue
        part = wkb.loads(bytes(g)).intersection(_clip)
        if part.is_empty:
            continue
        pieces = list(part.geoms) if hasattr(part, "geoms") else [part]
        for q in pieces:
            if q.geom_type == "LineString":
                # 長い川は、およそ900mおきに名前を置く
                ln = q.length * 100000
                k = max(1, int(ln // 900))
                for i in range(k):
                    c = q.interpolate((i + 0.5) / k, normalized=True)
                    wt_raw.append((nm, *to_xy(c.x, c.y)))
            elif q.geom_type == "Polygon":
                c = q.representative_point()
                wt_raw.append((nm, *to_xy(c.x, c.y)))
    waters = _merge(wt_raw, 600)
print("駅", len(stations), "橋", len(bridges), "川・運河", len(waters))
(OUT / "places.json").write_text(json.dumps({"signals": signals, "stations": stations, "bridges": bridges, "waters": waters},
                                            ensure_ascii=False, separators=(",", ":")))

# ---------------------------------------------------------------- 道路
WALK_EXCLUDE = {"motorway", "trunk_link", "motorway_link"}
CLS = ["primary", "secondary", "tertiary", "residential", "unclassified", "living_street",
       "service", "pedestrian", "footway", "path", "steps", "cycleway", "trunk", "track", "unknown"]

seg = [(i, c, (n or {}).get("primary"), g, cn, fl, wd)
       for i, st_, c, n, g, cn, fl, wd in read("segments.parquet", ["id", "subtype", "class", "names", "geometry",
                                                                    "connectors", "road_flags", "width_rules"])
       if st_ == "road"]


def covered(flags, name, a, b):
    """区間[a,b]のうち flag が付いている割合が半分以上か"""
    if not flags:
        return False
    tot = 0.0
    for f in flags:
        if name not in (f["values"] or []):
            continue
        bt = f["between"] or [0.0, 1.0]
        tot += max(0.0, min(b, bt[1]) - max(a, bt[0]))
    return tot >= (b - a) * 0.5 and tot > 0


node_id = {}
name_id = {None: 0}
nodes = []
edges = []
n_width = 0
for sid, cls, name, g, conns, flags, widths in seg:
    if cls in WALK_EXCLUDE or cls is None:
        continue
    line = wkb.loads(bytes(g))
    if line.geom_type != "LineString":
        continue
    xy = np.array([to_xy(x, y) for x, y in line.coords])
    segl = np.hypot(*np.diff(xy, axis=0).T)
    cum = np.concatenate([[0], np.cumsum(segl)])
    total = cum[-1]
    if total < 0.5:
        continue
    mx_, my_ = xy.mean(axis=0)
    if not (x0 - 50 < mx_ < x1 + 50 and y0 - 50 < my_ < y1 + 50):
        continue
    conns = sorted(conns or [], key=lambda c: c["at"])
    if len(conns) < 2:
        continue

    def point_at(t):
        d = t * total
        i = min(int(np.searchsorted(cum, d, side="right")) - 1, len(segl) - 1)
        r = 0 if segl[i] == 0 else (d - cum[i]) / segl[i]
        return xy[i] + (xy[i + 1] - xy[i]) * r

    for ca, cb in zip(conns[:-1], conns[1:]):
        a, b = ca["at"], cb["at"]
        if b - a <= 0:
            continue
        mid = [xy[i] for i in range(len(xy)) if a * total < cum[i] < b * total]
        pl = [point_at(a)] + mid + [point_at(b)]
        length = float(sum(math.hypot(q[0] - p[0], q[1] - p[1]) for p, q in zip(pl[:-1], pl[1:])))
        if length < 0.3:
            continue
        if covered(flags, "is_indoor", a, b):
            continue  # 建物内の通路は災害時に通れる保証がないので使わない
        ids = []
        for c, p in ((ca, pl[0]), (cb, pl[-1])):
            k = c["connector_id"]
            if k not in node_id:
                node_id[k] = len(nodes)
                nodes.append([round(float(p[0]), 1), round(float(p[1]), 1)])
            ids.append(node_id[k])
        # 道路沿いの想定浸水深（約10mおきに調べた最大値）
        n = max(2, int(length / 10) + 1)
        samp = []
        acc = [0.0]
        for p, q in zip(pl[:-1], pl[1:]):
            acc.append(acc[-1] + math.hypot(q[0] - p[0], q[1] - p[1]))
        for s in np.linspace(0, length, n):
            i = min(int(np.searchsorted(acc, s, side="right")) - 1, len(pl) - 2)
            r = 0 if acc[i + 1] == acc[i] else (s - acc[i]) / (acc[i + 1] - acc[i])
            samp.append(pl[i] + (pl[i + 1] - pl[i]) * r)
        fd = depth_at(np.array(samp), flood_v)
        sd = depth_at(np.array(samp), surge_v)
        w = None
        for wr in widths or []:
            w = wr["value"]
        if w is not None:
            n_width += 1
        if name not in name_id:
            name_id[name] = len(name_id)
        edges.append(
            {
                "a": ids[0],
                "b": ids[1],
                "l": round(length, 1),
                "c": CLS.index(cls) if cls in CLS else CLS.index("unknown"),
                "br": 1 if covered(flags, "is_bridge", a, b) else 0,
                "tn": 1 if covered(flags, "is_tunnel", a, b) else 0,
                "w": w,  # 幅員(m)。ほとんどの道路で null
                "fd": None if np.all(np.isnan(fd)) else round(float(np.nanmax(fd)), 2),
                "sd": None if np.all(np.isnan(sd)) else round(float(np.nanmax(sd)), 2),
                "n": name_id[name],
                "p": [round(float(v), 1) for p in pl[1:-1] for v in p],
            }
        )

# 最大の連結成分だけ残す（孤立した道は経路計算で行き止まりになるため）
parent = list(range(len(nodes)))


def find(i):
    while parent[i] != i:
        parent[i] = parent[parent[i]]
        i = parent[i]
    return i


for e in edges:
    parent[find(e["a"])] = find(e["b"])
count = {}
for i in range(len(nodes)):
    count[find(i)] = count.get(find(i), 0) + 1
main = max(count, key=count.get)
edges = [e for e in edges if find(e["a"]) == main]
remap = {}
new_nodes = []
for e in edges:
    for k in ("a", "b"):
        if e[k] not in remap:
            remap[e[k]] = len(new_nodes)
            new_nodes.append(nodes[e[k]])
        e[k] = remap[e[k]]
nodes = new_nodes
print("道路 ノード", len(nodes), "エッジ", len(edges), "橋", sum(e["br"] for e in edges),
      "幅員あり", n_width, "浸水深なし", sum(1 for e in edges if e["fd"] is None))

# ---------------------------------------------------------------- 水域
water = []
for cls, names_, g in read("water.parquet", ["class", "names", "geometry"]):
    name = (names_ or {}).get("primary")
    if cls in ("swimming_pool", "sea", "bay", "spring"):
        continue
    geom = wkb.loads(bytes(g))
    polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]
    for p in polys:
        if p.geom_type != "Polygon":
            continue
        q = Polygon([to_xy(x, y) for x, y in p.exterior.coords]).simplify(1.5)
        clip = Polygon([(x0 - 300, y0 - 300), (x1 + 300, y0 - 300), (x1 + 300, y1 + 300), (x0 - 300, y1 + 300)])
        q = q.buffer(0).intersection(clip)
        for part in list(q.geoms) if hasattr(q, "geoms") else [q]:
            if part.geom_type != "Polygon" or part.area < 30:
                continue
            water.append({"n": name, "p": [round(v, 1) for xy in list(part.exterior.coords)[:-1] for v in xy]})
print("水域", len(water))

# ---------------------------------------------------------------- 避難場所
KINDS = {"flood": "洪水", "surge": "高潮", "quake": "地震", "fire": "大規模な火事", "inland": "内水氾濫", "tsunami": "津波"}
node_tree = cKDTree(np.array(nodes))
shelters = []
for p in json.load(open(SRC / "shelters_raw.json")):
    lon, lat = float(p["経度"]), float(p["緯度"])
    if not (BBOX[0] < lon < BBOX[2] and BBOX[1] < lat < BBOX[3]):
        continue
    x, y = to_xy(lon, lat)
    dist, ni = node_tree.query([x, y])
    shelters.append(
        {
            "name": p["施設・場所名"],
            "addr": p["住所"],
            "muni": p["都道府県名及び市町村名"],
            "x": round(x, 1),
            "y": round(y, 1),
            "node": int(ni),
            "nodeDist": round(float(dist), 1),
            "kinds": [k for k, col in KINDS.items() if p.get(col) == "1"],
            "note": p.get("備考") or None,
        }
    )
print("避難場所", len(shelters), {k: sum(1 for s in shelters if k in s["kinds"]) for k in KINDS})

meta = {
    "area": "東京都中央区",
    "origin": {"lon": LON0, "lat": LAT0, "mx": MX, "my": MY},
    "bbox": BBOX,
    "grid": {"x0": round(x0, 2), "y0": round(y0, 2), "nx": nx, "ny": ny, "size": GRID, "reach": REACH},
    "roadClasses": CLS,
    "rivers": sorted(river_names, key=river_names.get, reverse=True),
    "sources": [
        {"what": "建物の形・高さ" + ("" if RISK25 is not None else "・想定浸水深（洪水は想定最大規模、高潮は東京都高潮浸水想定 平成30年3月）"),
         "name": "3D都市モデル（Project PLATEAU）東京都中央区 2023年度", "by": "国土交通省",
         "license": "CC BY 4.0", "via": "plateau-bridge (Yodo Labs) の配布物を加工"},
        *([{"what": "想定浸水深（洪水は都管理河川の想定最大規模、高潮は東京都高潮浸水想定区域図 令和6年12月19日）",
            "name": "3D都市モデル（Project PLATEAU）東京都中央区 2025年度", "by": "国土交通省",
            "license": "CC BY 4.0", "via": "建築物モデルの属性を建物IDで対応づけ"}] if RISK25 is not None else []),
        {"what": "指定緊急避難場所", "name": "指定緊急避難場所データ（2023年12月13日公開分）", "by": "国土地理院",
         "license": "国土地理院コンテンツ利用規約", "via": "mghs15/skhb-20231213-data を加工"},
        {"what": "道路・橋・水域", "name": "Overture Maps 2026-12-16.0（OpenStreetMap 由来）",
         "by": "© OpenStreetMap contributors, Overture Maps Foundation", "license": "ODbL 1.0", "via": "対象範囲を抽出して加工"},
        {"what": "堤防が切れたあとの時間ごとの浸水", "name": "浸水ナビ（地点別浸水シミュレーション検索システム）",
         "by": "国土地理院", "license": "国土地理院コンテンツ利用規約", "via": "荒川右岸 20.00k・21.00k 地点の時系列タイルを加工"},
    ],
}
sep = (",", ":")
(OUT / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
(OUT / "buildings.json").write_text(json.dumps(buildings, separators=sep))
# エッジは配列で持つ: [a, b, 長さ, 種別, 橋, トンネル, 幅員, 洪水深, 高潮深, 道路名番号, 途中の点]
packed = [[e["a"], e["b"], e["l"], e["c"], e["br"], e["tn"], e["w"], e["fd"], e["sd"], e["n"], e["p"]] for e in edges]
(OUT / "roads.json").write_text(json.dumps({"nodes": nodes, "names": list(name_id), "edges": packed},
                                           ensure_ascii=False, separators=sep))
(OUT / "water.json").write_text(json.dumps(water, ensure_ascii=False, separators=sep))
(OUT / "shelters.json").write_text(json.dumps(shelters, ensure_ascii=False, indent=1))
for f in sorted(OUT.iterdir()):
    print(f.name, f.stat().st_size)
