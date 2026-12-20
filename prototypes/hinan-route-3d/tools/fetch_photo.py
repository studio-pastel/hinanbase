"""国土地理院のシームレス空中写真（地理院タイル）を対象範囲ぶん取得し、3D の地面・屋根に貼る画像にする。

使い方:  python3 tools/fetch_photo.py <作業フォルダ> <出力フォルダ(public/photo)>

ズーム17（1画素 約1.2m）のタイルをつなぎ、スマートフォンでも扱える大きさ（1辺2048画素以下）に分けて保存する。
"""
import json
import math
import sys
import time
from pathlib import Path

import requests
from PIL import Image

WORK = Path(sys.argv[1]) / "photo"
OUT = Path(sys.argv[2])
WORK.mkdir(parents=True, exist_ok=True)
OUT.mkdir(parents=True, exist_ok=True)
BBOX = (139.755, 35.6445, 139.7945, 35.699)  # build_data.py と同じ範囲
Z = 17
LON0, LAT0 = (BBOX[0] + BBOX[2]) / 2, (BBOX[1] + BBOX[3]) / 2
MX, MY = 111320.0 * math.cos(math.radians(LAT0)), 110940.0
n = 2**Z


def tile(lon, lat):
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)


def lonlat(x, y):
    return x / n * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))


x0, y1 = tile(BBOX[0], BBOX[1])
x1, y0 = tile(BBOX[2], BBOX[3])
S = requests.Session()
W, H = (x1 - x0 + 1) * 256, (y1 - y0 + 1) * 256
mosaic = Image.new("RGB", (W, H))
for x in range(x0, x1 + 1):
    for y in range(y0, y1 + 1):
        f = WORK / f"{x}_{y}.jpg"
        if not f.exists():
            r = S.get(f"https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{Z}/{x}/{y}.jpg", timeout=30)
            r.raise_for_status()
            f.write_bytes(r.content)
            time.sleep(0.05)
        mosaic.paste(Image.open(f), ((x - x0) * 256, (y - y0) * 256))

# タイル4枚×4枚（1024画素）ごとではなく、8枚×8枚以内（2048画素以内）で分ける
STEP = 7
chunks = []
for i, cx in enumerate(range(x0, x1 + 1, STEP)):
    for j, cy in enumerate(range(y0, y1 + 1, STEP)):
        ex, ey = min(cx + STEP, x1 + 1), min(cy + STEP, y1 + 1)
        box = ((cx - x0) * 256, (cy - y0) * 256, (ex - x0) * 256, (ey - y0) * 256)
        name = f"p_{i}_{j}.jpg"
        mosaic.crop(box).save(OUT / name, quality=78, optimize=True)
        west, north = lonlat(cx, cy)
        east, south = lonlat(ex, ey)
        chunks.append({
            "file": name,
            # アプリ内の座標（m）。東がx、北がy
            "x0": round((west - LON0) * MX, 2), "x1": round((east - LON0) * MX, 2),
            "y0": round((south - LAT0) * MY, 2), "y1": round((north - LAT0) * MY, 2),
        })

# 引いて見たときに範囲の外が空白にならないよう、周辺を粗い写真（ズーム14、1画素 約8m）で1枚にまとめる
ZW = 14
nw = 2**ZW
PAD_LON, PAD_LAT = 0.075, 0.06
wx0 = int((BBOX[0] - PAD_LON + 180) / 360 * nw)
wx1 = int((BBOX[2] + PAD_LON + 180) / 360 * nw)
wy0 = int((1 - math.asinh(math.tan(math.radians(BBOX[3] + PAD_LAT))) / math.pi) / 2 * nw)
wy1 = int((1 - math.asinh(math.tan(math.radians(BBOX[1] - PAD_LAT))) / math.pi) / 2 * nw)
wide = Image.new("RGB", ((wx1 - wx0 + 1) * 256, (wy1 - wy0 + 1) * 256))
for x in range(wx0, wx1 + 1):
    for y in range(wy0, wy1 + 1):
        f = WORK / f"w{ZW}_{x}_{y}.jpg"
        if not f.exists():
            r = S.get(f"https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{ZW}/{x}/{y}.jpg", timeout=30)
            r.raise_for_status()
            f.write_bytes(r.content)
            time.sleep(0.05)
        wide.paste(Image.open(f), ((x - wx0) * 256, (y - wy0) * 256))
wide.save(OUT / "wide.jpg", quality=72, optimize=True)


def lonlat_w(x, y):
    return x / nw * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / nw))))


ww, wn = lonlat_w(wx0, wy0)
we, ws = lonlat_w(wx1 + 1, wy1 + 1)
wide_info = {"file": "wide.jpg", "x0": round((ww - LON0) * MX, 2), "x1": round((we - LON0) * MX, 2),
             "y0": round((ws - LAT0) * MY, 2), "y1": round((wn - LAT0) * MY, 2)}
(OUT / "photo.json").write_text(json.dumps({
    "source": "国土地理院 シームレス空中写真（地理院タイル）", "zoom": Z, "chunks": chunks, "wide": wide_info}, ensure_ascii=False, indent=1))
print(wide.size, (OUT / "wide.jpg").stat().st_size)
print(W, H, len(chunks), sum((OUT / c["file"]).stat().st_size for c in chunks))
