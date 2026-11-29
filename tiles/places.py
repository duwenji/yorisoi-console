"""The towns' names and readings in the base tiles (platform API-SPOT-TILES「町名の読み」, ADR-PLACE-READINGS P-7〜P-11).

The names and positions are the 大字・町丁目 of MLIT's 位置参照情報 (the zips the local events and the
municipality points use, REQ-LOCAL-EVENTS D-9), without their 丁目. The readings are Japan Post's
postal code data (`utf_ken_all.zip`: one line a 町域, its reading in full-width katakana). The two are
matched by the municipality's 5-digit code and the town's name.

A town goes in every tile within 1 km of one of its points, as the apps take the tiles a 1 km circle
reaches (API-SPOT-TILES AP-1). Left out: names of one character, a town with two readings, the names
in [SKIP], and, in a tile, a name with two readings there.
"""

from __future__ import annotations

import csv
import io
import math
import re
import unicodedata
import zipfile
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Callable, Iterable

import isj

KEN_ALL_URL = "https://www.post.japanpost.jp/service/search/zipcode/download/utf/zip/utf_ken_all.zip"
KEN_ALL_ATTRIBUTION = "郵便番号データ　日本郵便株式会社"
RADIUS_M = 1000.0
M_PER_DEG = 111_320.0
# A geohash of 5 characters is 13 bits of longitude and 12 of latitude (make_tiles).
CELL_LON = 360 / 2**13
CELL_LAT = 180 / 2**12

# Names that are common words, or read more than one way (ADR-PLACE-READINGS P-9, U-2).
SKIP = frozenset({
    "中央", "本町", "新町", "元町", "栄町", "旭町", "緑", "東", "西", "南", "北", "中町", "仲町", "宮町",
    "幸町", "寿町", "末広町", "大町", "上町", "下町", "表町", "本通", "駅前", "港町", "日の出", "朝日町",
    "中", "上", "下", "新田", "本郷", "大通", "城内", "城東", "城西", "城南", "城北", "公園",
})
NOT_LISTED = "以下に掲載がない場合"
CHOME = re.compile(r"[0-9０-９〇一二三四五六七八九十百]+丁目$")
PAREN = re.compile(r"[（(].*$")
HIRAGANA = re.compile(r"^[ぁ-ゖー]+$")


def town_of(oaza: str) -> str:
    """大谷田一丁目 → 大谷田, 大字上田 → 上田. A name that is only a 丁目 stays."""
    name = re.sub(r"^(大字|字)", "", oaza)
    return CHOME.sub("", name) or name


def key(name: str) -> str:
    """The town's name for the matching: `isj.normalize`, and ヶ・ケ・ヵ as one."""
    return isj.normalize(name).replace("ヶ", "ケ").replace("ヵ", "カ")


def hiragana(kana: str) -> str | None:
    """オオヤタ → おおやた; None when it has anything but kana and ー (digits, ・, letters)."""
    v = unicodedata.normalize("NFKC", kana).replace(" ", "")
    v = "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in v)
    return v if HIRAGANA.match(v) else None


def readings(ken_all_zip: bytes) -> dict[tuple[str, str], set[str]]:
    """Each (municipality code, town) of the postal code data to its readings."""
    with zipfile.ZipFile(io.BytesIO(ken_all_zip)) as z:
        name = next(n for n in z.namelist() if n.lower().endswith(".csv"))
        text = z.read(name).decode("utf-8-sig")
    out: dict[tuple[str, str], set[str]] = defaultdict(set)
    for r in csv.reader(io.StringIO(text)):
        # 全国地方公共団体コード, 旧郵便番号, 郵便番号, 都道府県名カナ, 市区町村名カナ, 町域名カナ, 都道府県名, 市区町村名, 町域名, ...
        if len(r) < 9:
            continue
        code, kana, town = r[0].strip(), r[5], r[8]
        if town == NOT_LISTED or town.endswith("一円"):
            continue
        town, kana = PAREN.sub("", town), PAREN.sub("", kana)
        if town and (reading := hiragana(kana)):
            out[(code, key(town))].add(reading)
    return out


def ken_all_date(ken_all_zip: bytes) -> str:
    """The date of the CSV in the zip (`YYYY-MM-DD`), for the attribution."""
    with zipfile.ZipFile(io.BytesIO(ken_all_zip)) as z:
        info = next(i for i in z.infolist() if i.filename.lower().endswith(".csv"))
    y, m, d = info.date_time[:3]
    return f"{y:04d}-{m:02d}-{d:02d}"


@dataclass
class Town:
    name: str
    reading: str
    points: list[tuple[float, float]] = field(default_factory=list)


@dataclass
class Report:
    towns: int = 0
    unmatched: int = 0
    ambiguous: int = 0
    skipped: int = 0

    def as_dict(self) -> dict:
        return {"towns": self.towns, "unmatched": self.unmatched, "ambiguous": self.ambiguous, "skipped": self.skipped}


def towns(prefectures: Iterable[isj.Prefecture], table: dict[tuple[str, str], set[str]], report: Report | None = None) -> list[Town]:
    """The towns with one reading, each with the points of its 大字・町丁目."""
    report = report if report is not None else Report()
    grouped: dict[tuple[str, str], list[tuple[float, float]]] = defaultdict(list)
    for pref in prefectures:
        for o in pref.oaza:
            grouped[(o.city_code, town_of(o.name))].append((o.lat, o.lon))
    out = []
    for (code, name), points in sorted(grouped.items()):
        if len(name) < 2 or name in SKIP:
            report.skipped += 1
            continue
        found = table.get((code, key(name)))
        if not found:
            report.unmatched += 1
            continue
        if len(found) > 1:
            report.ambiguous += 1
            continue
        out.append(Town(name, next(iter(found)), points))
    report.towns = len(out)
    return out


def cells_near(lat: float, lon: float, encode: Callable[[float, float], str], radius_m: float = RADIUS_M) -> set[str]:
    """The geohash cells (5 characters) any part of which is within [radius_m] of the point."""
    dlat = radius_m / M_PER_DEG
    dlon = radius_m / (M_PER_DEG * math.cos(math.radians(lat)))
    out = set()
    for i in range(math.floor((lat - dlat + 90) / CELL_LAT), math.floor((lat + dlat + 90) / CELL_LAT) + 1):
        south = i * CELL_LAT - 90
        for j in range(math.floor((lon - dlon + 180) / CELL_LON), math.floor((lon + dlon + 180) / CELL_LON) + 1):
            west = j * CELL_LON - 180
            # The cell's nearest point to [lat, lon].
            ny = min(max(lat, south), south + CELL_LAT)
            nx = min(max(lon, west), west + CELL_LON)
            dy = (lat - ny) * M_PER_DEG
            dx = (lon - nx) * M_PER_DEG * math.cos(math.radians(lat))
            if dx * dx + dy * dy <= radius_m * radius_m:
                out.add(encode(south + CELL_LAT / 2, west + CELL_LON / 2))
    return out


def by_tile(found: Iterable[Town], encode: Callable[[float, float], str]) -> dict[str, list[dict]]:
    """Each tile's `places`, in the order of the names; a name with two readings in a tile is left out of it."""
    tiles: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for t in found:
        for lat, lon in t.points:
            for h in cells_near(lat, lon, encode):
                tiles[h][t.name].add(t.reading)
    out = {}
    for h, names in tiles.items():
        places = [{"name": n, "reading": next(iter(r))} for n, r in sorted(names.items()) if len(r) == 1]
        if places:
            out[h] = places
    return out


def collect(
    store, get: Callable[..., object], load: Callable[[], bytes | None], save: Callable[[bytes], None],
    encode: Callable[[float, float], str], prefectures: Iterable[int] = range(1, 48),
) -> tuple[dict[str, list[dict]], dict]:
    """Each tile's `places` and what to report, from this week's postal code data (the last kept copy
    when it can't be had) and every prefecture's 大字・町丁目 zip ([store]: `events.IsjStore`). Raises when
    a prefecture's zip or any postal code data can't be had, so that last week's `places` stay."""
    r = get(KEN_ALL_URL)
    if r.status == 200 and r.body:
        ken = r.body
        save(ken)
    elif (ken := load()) is None:
        raise IOError(f"postal code data: HTTP {r.status}")
    prefs, files = [], []
    for p in prefectures:
        oaza = store.zip("oaza", p)
        if oaza is None:
            raise IOError(f"no 大字・町丁目 data for {p:02d}")
        prefs.append(isj.read(p, None, oaza))
        files.append(f"{isj.ATTRIBUTION['oaza']}（{isj.data_year(oaza)}年、{p:02d}000-{store.versions['oaza']}.zip）")
    report = Report()
    tiles = by_tile(towns(prefs, readings(ken), report), encode)
    return tiles, {**report.as_dict(), "tiles": len(tiles), "kenAll": ken_all_date(ken), "isjFiles": files}
