"""避難場所ごとの航空写真（国土地理院 シームレス空中写真）を切り出す。

使い方:  python3 tools/fetch_shelter_photos.py public/data public/shelters

shelters.json の並び順に 0.jpg, 1.jpg … を作る。施設を中心に 東西約190m × 南北約120m。
地上から撮った写真ではない（全施設にそろう公開写真が航空写真だけのため）。
"""
import io
import json
import math
import sys
from pathlib import Path

import requests
from PIL import Image

DATA = Path(sys.argv[1])
OUT = Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)
meta = json.loads((DATA / "meta.json").read_text())
shelters = json.loads((DATA / "shelters.json").read_text())
o = meta["origin"]
Z = 18
n = 2**Z
S = requests.Session()
cache = {}


def tile(tx, ty):
    if (tx, ty) not in cache:
        r = S.get(f"https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{Z}/{tx}/{ty}.jpg", timeout=60)
        r.raise_for_status()
        cache[(tx, ty)] = Image.open(io.BytesIO(r.content)).convert("RGB")
    return cache[(tx, ty)]


for i, s in enumerate(shelters):
    lon, lat = o["lon"] + s["x"] / o["mx"], o["lat"] + s["y"] / o["my"]
    px = (lon + 180) / 360 * n * 256
    py = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n * 256
    mpp = 156543.03392 * math.cos(math.radians(lat)) / n  # 1画素の長さ(m)
    w, h = round(190 / mpp), round(120 / mpp)
    x0, y0 = round(px - w / 2), round(py - h / 2)
    im = Image.new("RGB", (w, h))
    for tx in range(x0 // 256, (x0 + w) // 256 + 1):
        for ty in range(y0 // 256, (y0 + h) // 256 + 1):
            im.paste(tile(tx, ty), (tx * 256 - x0, ty * 256 - y0))
    im.resize((480, 303), Image.LANCZOS).save(OUT / f"{i}.jpg", quality=78, optimize=True)
print("写真", len(shelters), "枚")
