"""国土地理院の指定緊急避難場所データ(PMTiles)から、対象範囲の施設を取り出す。

使い方:  python3 tools/extract_shelters.py <skhb.pmtiles> <出力フォルダ>
入力は https://github.com/mghs15/skhb-20231213-data の skhb.pmtiles（2023年12月13日公開分）。
"""
import json
import sys

import mapbox_vector_tile as mvt
from pmtiles.reader import MmapSource, Reader

reader = Reader(MmapSource(open(sys.argv[1], "rb")))
found = {}
# ズーム11のタイルには施設が1件ずつ入っている。中央区にかかる4枚を読む
for x, y in [(1818, 806), (1819, 806), (1818, 807), (1819, 807)]:
    tile = reader.get(11, x, y)
    if not tile:
        continue
    for feature in mvt.decode(tile)["cluster"]["features"]:
        p = {k.lstrip("\ufeff"): v for k, v in feature["properties"].items()}
        if "緯度" in p:
            found[(p["市町村コード"], p["NO"])] = p
json.dump(list(found.values()), open(f"{sys.argv[2]}/shelters_raw.json", "w"), ensure_ascii=False)
print(len(found), "件")
