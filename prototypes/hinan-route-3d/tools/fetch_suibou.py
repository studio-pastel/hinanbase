"""浸水ナビ（国土地理院）から、破堤後の時間ごとの浸水のひろがりを取り出す。

使い方:
  python3 tools/fetch_suibou.py list  <作業フォルダ>            対象範囲に影響する想定破堤点を調べる
  python3 tools/fetch_suibou.py tiles <作業フォルダ> <破堤点ID>  その破堤点の時系列タイルを保存する

API 仕様: 「浸水ナビ API 仕様及び使用方法の説明書」。タイルは浸水深の区分で色分けされた画像で、
深さの数値そのものは入っていない。データの無いタイルは 404 が返る（正常）。
"""
import json
import math
import sys
import time
from pathlib import Path

import requests
import requests.adapters
from urllib3.util.ssl_ import create_urllib3_context

BASE = "https://suiboumap.gsi.go.jp/shinsuimap"
BBOX = (139.755, 35.6445, 139.7945, 35.699)  # build_data.py と同じ範囲
ZOOM = 14


class LegacyTLS(requests.adapters.HTTPAdapter):
    """浸水ナビのサーバーは古い方式の再ネゴシエーションを使う。証明書の検証はそのまま行う"""

    def init_poolmanager(self, *a, **kw):
        ctx = create_urllib3_context()
        ctx.load_default_certs()
        ctx.options |= 0x4  # ssl.OP_LEGACY_SERVER_CONNECT
        kw["ssl_context"] = ctx
        return super().init_poolmanager(*a, **kw)

    def proxy_manager_for(self, proxy, **kw):
        ctx = create_urllib3_context()
        ctx.load_default_certs()
        ctx.options |= 0x4
        kw["ssl_context"] = ctx
        return super().proxy_manager_for(proxy, **kw)


S = requests.Session()
S.mount("https://", LegacyTLS())
S.headers["User-Agent"] = "hinan-route-3d-prototype"


def tile_xy(lon, lat, z):
    n = 2**z
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)


def get_json(path, **params):
    r = S.get(f"{BASE}/Api/Public/{path}", params=params, timeout=30)
    r.raise_for_status()
    return r.json()


def cmd_list(work: Path):
    """範囲内の格子点で破堤点を検索し、どの破堤点が何地点で「最大の浸水深」になるかを数える"""
    found = {}
    nx, ny = 5, 7
    for i in range(nx):
        for j in range(ny):
            lon = BBOX[0] + (BBOX[2] - BBOX[0]) * (i + 0.5) / nx
            lat = BBOX[1] + (BBOX[3] - BBOX[1]) * (j + 0.5) / ny
            for bp in get_json("GetBreakPoint", lon=lon, lat=lat):
                e = found.setdefault(bp["ID"], {**bp, "hits": 0, "depthMax": 0, "startMax": 0})
                e["hits"] += 1
                e["depthMax"] += 1 if bp.get("isDepthMax") else 0
                e["startMax"] += 1 if bp.get("isStartMax") else 0
            time.sleep(0.2)
    out = sorted(found.values(), key=lambda b: (-b["hits"], -b["depthMax"]))
    (work / "breakpoints.json").write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(len(out), "破堤点")
    for b in out[:25]:
        print(b["ID"], b["EntryRiverName"], b["BPLocation"], "規模", b["CSVScale"], "届く地点", b["hits"],
              "最大深", b["depthMax"], "最速", b["startMax"], "時刻数", len(b["BPTime"]), "最終", max(b["BPTime"]))


def cmd_tiles(work: Path, bpid: str):
    bp = next(b for b in json.loads((work / "breakpoints.json").read_text()) if b["ID"] == bpid)
    scale = {1: "L1", -1: "L1b"}.get(bp["CSVScale"], "L2")
    river = bp["RiverCode"] + ("" if bp["SubRiverCode"] in ("_", "", None) else bp["SubRiverCode"])
    root = f"{BASE}/Tile/{bp['OfficeCode']}/{scale}/{river}/{bp['BPName']}"
    x0, y1 = tile_xy(BBOX[0], BBOX[1], ZOOM)
    x1, y0 = tile_xy(BBOX[2], BBOX[3], ZOOM)
    out = work / "suibou" / bpid
    layers = [(f"{bp['BPName']}_{m:05d}m", f"{m:05d}") for m in sorted(bp["BPTime"])] + [(f"{bp['BPName']}_MAX/overlayer", "max")]
    n = 0
    for path, name in layers:
        d = out / name
        d.mkdir(parents=True, exist_ok=True)
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                f = d / f"{x}_{y}.png"
                if f.exists() or (d / f"{x}_{y}.none").exists():
                    continue
                r = S.get(f"{root}/{path}/{ZOOM}/{x}/{y}.png", timeout=30)
                if r.status_code == 200:
                    f.write_bytes(r.content)
                    n += 1
                elif r.status_code == 404:
                    (d / f"{x}_{y}.none").touch()
                else:
                    r.raise_for_status()
                time.sleep(0.05)
    (out / "bp.json").write_text(json.dumps({**bp, "zoom": ZOOM, "tiles": [x0, y0, x1, y1]}, ensure_ascii=False, indent=1))
    print("保存したタイル", n, "→", out)


if __name__ == "__main__":
    work = Path(sys.argv[2])
    work.mkdir(parents=True, exist_ok=True)
    if sys.argv[1] == "list":
        cmd_list(work)
    else:
        cmd_tiles(work, sys.argv[3])
