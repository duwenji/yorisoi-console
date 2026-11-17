"""Addresses to positions with MLIT's 位置参照情報 (platform REQ-LOCAL-EVENTS D-9, F-13, F-15, F-15a).

The data comes per prefecture as two zipped CSVs (Shift_JIS):

- 街区レベル (`gaiku`, e.g. version `24.0a`): a point for each block of a 住居表示 area and each
  lot number (地番), inside the city planning areas
- 大字・町丁目レベル (`oaza`, e.g. version `19.0b`): a point for each 大字 or 町丁目, all over Japan

`Prefecture.locate` matches an address in the same steps for both kinds of area: prefecture,
municipality, 大字・町丁目, then the block or lot number. A match to the number is a `point`; a
match to the 大字・町丁目 only is an `area` (its name and point). Anything less is no match.
"""

from __future__ import annotations

import csv
import io
import math
import re
import unicodedata
import zipfile
from dataclasses import dataclass, field

URL = "https://nlftp.mlit.go.jp/isj/dls/data/{version}/{pref:02d}000-{version}.zip"
ATTRIBUTION = {"gaiku": "街区レベル位置参照情報　国土交通省", "oaza": "大字・町丁目位置参照情報　国土交通省"}
M_PER_DEG = 111_320.0

PREFECTURES = (
    "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県",
    "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県",
    "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
    "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県",
    "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
)

KANJI_DIGITS = {"〇": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
KANJI_NUMBER = re.compile(r"[〇一二三四五六七八九十百千]+")
DASHES = re.compile(r"[‐‑‒–—―−ーｰ－─━]")


def kanji_to_int(s: str) -> int:
    """二十三 → 23, 二〇三五 → 2035."""
    if all(c in KANJI_DIGITS for c in s):
        return int("".join(str(KANJI_DIGITS[c]) for c in s))
    total, current = 0, 0
    for c in s:
        if c in KANJI_DIGITS:
            current = KANJI_DIGITS[c]
        else:
            unit = {"十": 10, "百": 100, "千": 1000}[c]
            total += (current or 1) * unit
            current = 0
    return total + current


def normalize(s: str) -> str:
    """One spelling for the matching: half-width digits, no spaces, 丁目 and numbers in digits, `-` between numbers."""
    v = unicodedata.normalize("NFKC", s or "")
    v = re.sub(r"\s+", "", v)
    v = DASHES.sub("-", v)
    # Kanji numbers before 丁目・番・号・地割 (and after 第) become digits.
    v = re.sub(r"(" + KANJI_NUMBER.pattern + r")(?=丁目|番|号|地割)", lambda m: str(kanji_to_int(m[1])), v)
    v = re.sub(r"番地の?|番の?|の(?=\d)", "-", v)
    v = re.sub(r"(?<=\d)号", "", v)
    v = re.sub(r"(?<=\d)-+(?=\d)", "-", v)
    return v.rstrip("-")


def check_digit(code5: str) -> str:
    """The sixth digit of a municipality's code (全国地方公共団体コード)."""
    r = sum(int(d) * w for d, w in zip(code5, (6, 5, 4, 3, 2))) % 11
    return str((11 - r) % 10)


@dataclass
class Oaza:
    city_code: str
    city: str
    name: str
    lat: float
    lon: float


@dataclass
class Match:
    precision: str  # point | area
    lat: float
    lon: float
    area: str  # municipality and 大字・町丁目, e.g. 垂水市本町


@dataclass
class Prefecture:
    code: int
    name: str
    oaza: list[Oaza] = field(default_factory=list)
    # (city, normalized 大字・町丁目) -> [(normalized 小字, number, lat, lon)]
    blocks: dict[tuple[str, str], list[tuple[str, str, float, float]]] = field(default_factory=dict)

    @property
    def cities(self) -> dict[str, str]:
        """Each municipality's name to its 5-digit code."""
        return {o.city: o.city_code for o in self.oaza}

    def city_bounds(self, code5: str, margin_m: float = 2000.0) -> tuple[float, float, float, float] | None:
        """South, west, north, east around the municipality's 大字・町丁目 points, widened by [margin_m] (F-13)."""
        pts = [(o.lat, o.lon) for o in self.oaza if o.city_code == code5]
        if not pts:
            return None
        s, n = min(p[0] for p in pts), max(p[0] for p in pts)
        w, e = min(p[1] for p in pts), max(p[1] for p in pts)
        dlat = margin_m / M_PER_DEG
        dlon = margin_m / (M_PER_DEG * math.cos(math.radians((s + n) / 2)))
        return s - dlat, w - dlon, n + dlat, e + dlon

    def city_of(self, address: str, code5: str | None) -> tuple[str, str] | None:
        """The municipality's (name, code) the address starts with, after the prefecture, and the rest."""
        a = normalize(address)
        if a.startswith(self.name):
            a = a[len(self.name):]
        names = sorted(self.cities.items(), key=lambda kv: -len(kv[0]))
        for city, code in names:
            if a.startswith(normalize(city)):
                return code, a[len(normalize(city)):]
        if code5 and code5 in self.cities.values():
            return code5, a
        return None

    def locate(self, address: str, code5: str | None = None) -> Match | None:
        """The address's point (to the block or lot) or area (to the 大字・町丁目), or None (F-15)."""
        found = self.city_of(address, code5)
        if found is None:
            return None
        code, rest = found
        if code5 and code != code5:
            return None
        rest = re.sub(r"^(大字|字)", "", rest)
        # The longest 大字・町丁目 the rest starts with (本町 before 本).
        candidates = [
            (len(spelled), o) for o in self.oaza if o.city_code == code for spelled in _spellings(normalize(o.name)) if rest.startswith(spelled)
        ]
        if not candidates:
            return None
        length, best = max(candidates, key=lambda c: c[0])
        area = Match("area", best.lat, best.lon, f"{best.city}{best.name}")
        rest = rest[length:].lstrip("-")
        for koaza, number, lat, lon in self.blocks.get((best.city, normalize(best.name)), []):
            if koaza:
                tail = re.sub(r"^字", "", rest)
                if not tail.startswith(koaza):
                    continue
                tail = tail[len(koaza):]
            else:
                tail = rest
            m = re.match(r"(\d+)", tail)
            if m and m[1] == number:
                return Match("point", lat, lon, area.area)
        return area


def _spellings(oaza: str) -> list[str]:
    """How an address may write the 大字・町丁目: `青葉町1丁目` also as `青葉町1-`."""
    out = [oaza]
    if m := re.fullmatch(r"(.+?)(\d+)丁目", oaza):
        out.append(f"{m[1]}{m[2]}-")
    return out


def read(code: int, gaiku_zip: bytes | None, oaza_zip: bytes) -> Prefecture:
    """One prefecture's tables from the two zips (the 街区 one may be missing: no city planning area)."""
    pref = Prefecture(code, PREFECTURES[code - 1])
    for r in _rows(oaza_zip)[1:]:
        # 都道府県コード, 都道府県名, 市区町村コード, 市区町村名, 大字町丁目コード, 大字町丁目名, 緯度, 経度, ...
        if len(r) >= 8:
            pref.oaza.append(Oaza(r[2].zfill(5), r[3], r[5], float(r[6]), float(r[7])))
    if gaiku_zip:
        for r in _rows(gaiku_zip)[1:]:
            # 都道府県名, 市区町村名, 大字・丁目名, 小字・通称名, 街区符号・地番, 座標系番号, X, Y, 緯度, 経度, ...
            if len(r) >= 10:
                key = (r[1], normalize(r[2]))
                pref.blocks.setdefault(key, []).append((normalize(r[3]), normalize(r[4]), float(r[8]), float(r[9])))
    return pref


def _rows(data: bytes) -> list[list[str]]:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        name = next(n for n in z.namelist() if n.lower().endswith(".csv"))
        text = z.read(name).decode("cp932", errors="replace")
    return list(csv.reader(io.StringIO(text)))


def data_year(data: bytes) -> str:
    """The year the data is of, from the CSV's name (`46_2025.csv`), for the attribution."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        name = next(n for n in z.namelist() if n.lower().endswith(".csv"))
    m = re.search(r"_(\d{4})\.csv$", name)
    return m[1] if m else ""


def prefecture_of(address: str) -> int | None:
    a = normalize(address)
    for i, p in enumerate(PREFECTURES, start=1):
        if a.startswith(p):
            return i
    return None
