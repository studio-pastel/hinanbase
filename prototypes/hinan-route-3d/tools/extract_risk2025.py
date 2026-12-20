"""PLATEAU 2025年版の建築物 3D Tiles（tools/fetch_lod2.py で取得）から、建物ごとの想定浸水深を取り出す。

使い方:  python3 tools/extract_risk2025.py <tileset.json と data/ のあるフォルダ> <入力フォルダ>/risk2025.json

出力は gml_id をキーにした {flood, river, surge}。値の無い項目は null のまま（埋めない）。
洪水は河川ごとの想定最大規模（L2）のうち最も深い値と、その河川名。
"""
import json
import struct
import sys
from pathlib import Path

SRC = Path(sys.argv[1])
OUT = Path(sys.argv[2])
FLOOD = "_L2（想定最大規模）_浸水深"
SURGE = "高潮浸水想定_"

leaves = []


def walk(n):
    if n.get("content", {}).get("uri") and not n.get("children"):
        leaves.append(n["content"]["uri"])
    for c in n.get("children", []):
        walk(c)


walk(json.loads((SRC / "tileset.json").read_text())["root"])
out, fields = {}, set()
for uri in leaves:
    b = (SRC / uri).read_bytes()
    ftj, ftb, btj, _ = struct.unpack("<4I", b[12:28])
    bt = json.loads(b[28 + ftj + ftb : 28 + ftj + ftb + btj])
    for i, gid in enumerate(bt["gml_id"]):
        flood = river = surge = None
        for k, v in bt.items():
            if not isinstance(v, list) or not k.endswith("_浸水深") or v[i] is None:
                continue
            fields.add(k)
            if k.startswith(SURGE):
                surge = v[i] if surge is None else max(surge, v[i])
            elif k.endswith(FLOOD) and (flood is None or v[i] > flood):
                flood, river = v[i], k[: -len(FLOOD)]
        out[gid] = {"flood": flood, "river": river, "surge": surge}
OUT.write_text(json.dumps({"fields": sorted(fields), "buildings": out}, ensure_ascii=False, separators=(",", ":")))
print("建物", len(out), "洪水あり", sum(1 for v in out.values() if v["flood"] is not None),
      "高潮あり", sum(1 for v in out.values() if v["surge"] is not None))
for f in sorted(fields):
    print(" ", f)
