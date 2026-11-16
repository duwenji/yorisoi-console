"""The rows of a municipality's event list (platform REQ-LOCAL-EVENTS F-3, F-7〜F-12).

A list is a CSV in the shape of the Digital Agency's standard open dataset「イベント一覧」, in its
current version or an older one (e.g. `住所` for `所在地_連結表記`). `read_csv` turns the bytes into
`Row`s; `parse_date` and `parse_time` read the dates and times the lists are written with; `judge`
tells whether a row is an event someone passing by can drop in on, and why not.
"""

from __future__ import annotations

import csv
import io
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, timedelta

# The columns every list must have (F-3), and what each value is read from: the current version's
# name first, then the older versions'.
REQUIRED = ("イベント名", "開始日", "終了日", "場所名称")
COLUMNS: dict[str, tuple[str, ...]] = {
    "code": ("所在地_全国地方公共団体コード", "全国地方公共団体コード", "都道府県コード又は市区町村コード"),
    "publisher": ("地方公共団体名",),
    "id": ("ID",),
    "name": ("イベント名",),
    "start_date": ("開始日",),
    "end_date": ("終了日",),
    "start_time": ("開始時間",),
    "end_time": ("終了時間",),
    "venue": ("場所名称",),
    "address": ("所在地_連結表記", "住所"),
    "lat": ("緯度",),
    "lon": ("経度",),
    "abstract": ("概要",),
    "description": ("説明",),
    "conditions": ("開催条件",),
    "remarks": ("開始日時特記事項",),
    "url": ("URL",),
    "contents_url": ("コンテンツURL",),
    "status": ("状態",),
    "kind": ("イベント種類",),
    "keyword": ("キーワード",),
    "tags": ("タグ",),
    "capacity": ("定員",),
    "apply": ("参加申込方法",),
    "apply_url": ("申込URL",),
    "web": ("Web開催",),
    "prefecture": ("所在地_都道府県", "都道府県名"),
    "city": ("所在地_市区町村", "市区町村名"),
}

# Other spellings of the columns, read as the standard ones: the English names some lists use
# (BODIK's export of the same items), and small differences.
ALIASES: dict[str, str] = {
    "prefectures_code": "都道府県コード又は市区町村コード", "prefecture_name": "都道府県名", "municipality_name": "市区町村名",
    "name": "イベント名", "event_fields": "イベント種類", "start_date": "開始日", "end_date": "終了日",
    "start_time": "開始時間", "end_time": "終了時間", "start_date_description": "開始日時特記事項", "description": "説明",
    "location_name": "場所名称", "address": "住所", "latitude": "緯度", "longitude": "経度", "capacity": "定員",
    "application_howto": "参加申込方法", "url": "URL", "イベント名称": "イベント名",
}
# Read as the standard column only when the list has no column of that name.
FALLBACKS: dict[str, str] = {"場所": "場所名称"}

# What a list writes for "none" in a column that should be empty.
NONE = {"", "なし", "無", "無し", "不要", "-", "－", "ー", "―", "0", "なし。", "特になし"}

MAX_DAYS = 31


def norm(s: str) -> str:
    """Full-width letters and digits to half-width, spaces trimmed (NFKC)."""
    return unicodedata.normalize("NFKC", s or "").strip()


def decode(data: bytes) -> str:
    """UTF-8 (with or without a BOM), else Shift_JIS (F-3)."""
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp932", errors="replace")


@dataclass
class Row:
    values: dict[str, str]
    has_id_column: bool = False

    def get(self, key: str) -> str:
        return self.values.get(key, "")

    def present(self, key: str) -> bool:
        return norm(self.get(key)) not in NONE


@dataclass
class Table:
    rows: list[Row] = field(default_factory=list)
    header: list[str] = field(default_factory=list)

    @property
    def has_required(self) -> bool:
        return all(c in self.header for c in REQUIRED)


def read_csv(data: bytes) -> Table:
    """The rows by the names of `COLUMNS`; an empty table when the header lacks a required column."""
    text = decode(data)
    reader = csv.reader(io.StringIO(text))
    try:
        header = [norm(h).strip('"') for h in next(reader)]
    except StopIteration:
        return Table()
    header = [ALIASES.get(h.lower(), ALIASES.get(h, h)) for h in header]
    header = [FALLBACKS[h] if h in FALLBACKS and FALLBACKS[h] not in header else h for h in header]
    table = Table(header=header)
    if not table.has_required:
        return table
    where = {key: next((header.index(n) for n in names if n in header), None) for key, names in COLUMNS.items()}
    for cells in reader:
        if not any(c.strip() for c in cells):
            continue
        values = {key: cells[i].strip() for key, i in where.items() if i is not None and i < len(cells)}
        table.rows.append(Row(values, has_id_column=where["id"] is not None))
    return table


# ---- dates and times (F-8, F-9) ----

DATE = [
    re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})"),
    re.compile(r"(\d{4})/(\d{1,2})/(\d{1,2})"),
    re.compile(r"(\d{4})年(\d{1,2})月(\d{1,2})日"),
]


ERAS = {"令和": 2018, "平成": 1988}


def parse_date(s: str) -> date | None:
    """`YYYY-MM-DD`, `YYYY/M/D` or `YYYY年M月D日` (full-width digits, and 令和・平成 too), with a time or weekday after it."""
    v = norm(s)
    if m := re.match(r"(令和|平成)(元|\d{1,2})年", v):
        v = f"{ERAS[m[1]] + (1 if m[2] == '元' else int(m[2]))}年" + v[m.end():]
    for p in DATE:
        if m := p.fullmatch(v) or p.match(v):
            if m.end() < len(v) and not re.fullmatch(r"[ T]?\d{1,2}:\d{2}(:\d{2})?|\(.\)|（.）", v[m.end():].strip()):
                return None
            try:
                return date(int(m[1]), int(m[2]), int(m[3]))
            except ValueError:
                return None
    return None


def parse_time(s: str) -> str | None:
    """`hh:mm`, `hh:mm:ss` or a day's fraction as Excel writes it (`0.75` is 18:00), as `HH:MM`."""
    v = norm(s)
    if m := re.fullmatch(r"(\d{1,2}):(\d{2})(:\d{2})?", v):
        h, mi = int(m[1]), int(m[2])
    elif re.fullmatch(r"0?\.\d+|0|1", v):
        minutes = round(float(v) * 24 * 60)
        h, mi = divmod(minutes, 60)
    else:
        return None
    return f"{h:02d}:{mi:02d}" if 0 <= h < 24 and 0 <= mi < 60 else None


def dates(row: Row) -> tuple[date, date] | None:
    """The first and last day, or None when they can't be read or don't make sense (F-8, D-7)."""
    start = parse_date(row.get("start_date"))
    if start is None:
        return None
    end = parse_date(row.get("end_date")) if row.present("end_date") else start
    if end is None or end < start or (end - start) > timedelta(days=MAX_DAYS):
        return None
    return start, end


# ---- which rows to keep (F-10〜F-12) ----

STOPPED = ("中止", "延期", "終了")


@dataclass
class Words:
    exclude: list[str]
    keep: list[str]


def judge(row: Row, words: Words) -> tuple[bool, str]:
    """Whether to keep the row, and the reason: `kept:<word>`, or why it was left out."""
    status = norm(row.get("status"))
    if any(s in status for s in STOPPED):
        return False, "status"
    if norm(row.get("web")) in ("有", "有り", "あり", "○"):
        return False, "web"
    for key in ("capacity", "apply", "apply_url"):
        if row.present(key):
            return False, key
    title = norm(row.get("name")) + " " + norm(row.get("kind"))
    for w in words.exclude:
        if w in title:
            return False, f"exclude:{w}"
    text = title + " " + norm(row.get("keyword")) + " " + norm(row.get("tags"))
    for w in words.keep:
        if w in text:
            return True, f"kept:{w}"
    return False, "no_keep_word"
