"""fetch_suibou.py で保存した時系列タイルを、アプリ用の timeline.json にする。

使い方:  python3 tools/build_timeline.py <作業フォルダ> <出力フォルダ>

build_data.py が作った meta.json のグリッド（1マス12m）に合わせ、各マスの浸水深の区分を時刻ごとに持つ。
タイルの色は浸水深の区分を表す。区分の番号: 0=浸水なし, 1=0.5m未満, 2=0.5〜3m, 3=3〜5m, 4=5〜10m, 5=10〜20m, 6=20m以上
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image

WORK = Path(sys.argv[1])
OUT = Path(sys.argv[2])
meta = json.loads((OUT / "meta.json").read_text())
g, o = meta["grid"], meta["origin"]

RANK_COLORS = {(247, 245, 169): 1, (255, 216, 192): 2, (255, 183, 183): 3, (255, 145, 145): 4, (242, 133, 201): 5, (220, 122, 220): 6}


def rle(a):
    """[値, 連続数, 値, 連続数, ...]"""
    a = np.asarray(a).ravel()
    cut = np.flatnonzero(np.diff(a)) + 1
    starts = np.concatenate([[0], cut])
    lens = np.diff(np.concatenate([starts, [len(a)]]))
    out = np.empty(len(starts) * 2, dtype=int)
    out[0::2] = a[starts]
    out[1::2] = lens
    return out.tolist()


scenarios = []
for d in sorted((WORK / "suibou").iterdir()):
    bp = json.loads((d / "bp.json").read_text())
    z = bp["zoom"]
    tx0, ty0, tx1, ty1 = bp["tiles"]
    n = 2**z
    # 各マスの中心が、タイルを並べた画像のどの画素にあたるか
    xs = g["x0"] + np.arange(g["nx"]) * g["size"]
    ys = g["y0"] + np.arange(g["ny"]) * g["size"]
    lon = o["lon"] + xs / o["mx"]
    lat = o["lat"] + ys / o["my"]
    px = ((lon + 180) / 360 * n - tx0) * 256
    py = ((1 - np.arcsinh(np.tan(np.radians(lat))) / math.pi) / 2 * n - ty0) * 256
    W, H = (tx1 - tx0 + 1) * 256, (ty1 - ty0 + 1) * 256
    ix = np.clip(px.astype(int), 0, W - 1)
    iy = np.clip(py.astype(int), 0, H - 1)
    inside = ((px >= 0) & (px < W))[None, :] & ((py >= 0) & (py < H))[:, None]

    def frame(name):
        mosaic = np.zeros((H, W), dtype=np.uint8)
        unknown = set()
        for f in (d / name).glob("*.png"):
            x, y = map(int, f.stem.split("_"))
            im = np.asarray(Image.open(f).convert("RGBA"))
            tile = np.zeros((256, 256), dtype=np.uint8)
            for rgb in {tuple(c) for c in im[im[..., 3] > 0][:, :3].reshape(-1, 3).tolist()}:
                if rgb not in RANK_COLORS:
                    unknown.add(rgb)
                    continue
                tile[(im[..., 0] == rgb[0]) & (im[..., 1] == rgb[1]) & (im[..., 2] == rgb[2]) & (im[..., 3] > 0)] = RANK_COLORS[rgb]
            mosaic[(y - ty0) * 256:(y - ty0 + 1) * 256, (x - tx0) * 256:(x - tx0 + 1) * 256] = tile
        if unknown:
            raise SystemExit(f"凡例にない色があります: {unknown}")
        return np.where(inside, mosaic[iy[:, None], ix[None, :]], 0)

    minutes = sorted(bp["BPTime"])
    frames, prev = [], None
    arrive = np.full((g["ny"], g["nx"]), -1, dtype=int)  # 初めて浸水が現れる時刻の番号
    for i, m in enumerate(minutes):
        a = frame(f"{m:05d}")
        arrive[(arrive < 0) & (a > 0)] = i
        frames.append(None if prev is not None and np.array_equal(a, prev) else rle(a))
        prev = a
    mx = frame("max")
    scenarios.append({
        "id": bp["ID"], "river": bp["EntryRiverName"], "location": bp["BPLocation"],
        "scale": {1: "計画規模", -1: "降雨規模未区分"}.get(bp["CSVScale"], "想定最大規模"),
        "minutes": minutes, "frames": frames, "arrive": rle(arrive), "max": rle(mx),
    })
    wet = int((arrive >= 0).sum())
    first = minutes[int(arrive[arrive >= 0].min())] if wet else None
    print(bp["BPLocation"], "浸水するマス", wet, "最初に届く時刻(分)", first, "変化のある時刻", sum(f is not None for f in frames))

out = {
    "source": "浸水ナビ（国土地理院）地点別浸水シミュレーション検索システム",
    "rankLabels": ["浸水なし", "0.5m未満", "0.5〜3m", "3〜5m", "5〜10m", "10〜20m", "20m以上"],
    "rankFloor": [0, 0, 0.5, 3, 5, 10, 20],
    "scenarios": scenarios,
}
(OUT / "timeline.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
print("timeline.json", (OUT / "timeline.json").stat().st_size)
