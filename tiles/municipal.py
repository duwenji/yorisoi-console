"""The municipalities' 観光施設一覧, 文化財一覧 and 公園一覧 for the `refs` layer (platform REQ-SPOT-REFERENCES F-6〜F-10,
F-27, API-SPOT-TILES「参考の文章の層」).

Runs inside the weekly batch like the local events (`events.py`):

1. `collect`: finds the lists in the same catalogs (CKAN, F-6), fetches each CSV politely with its last
   ETag, and reads the rows that have a position and a description long enough (F-7, F-9, F-10)
2. `match`: once the spots are read, ties each row to the one spot within 200 m of the same name (F-8)

What was fetched is kept (`State`) in the bucket under `_state/`, for the ETags, for the day each list
was last fetched (an entry's `retrieved`, so an unchanged list doesn't change the tiles) and for a list
that can't be fetched next time (used once more).
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import re
import urllib.parse
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Callable

import event_rows as er
import events as ev
import wikipedia as wp

LIMIT = 300
NEAR_M = 200.0
PAGE = 100
# The lists, by the word their titles have (F-6, F-27); the heritage first, as the tiles order them.
SOURCES = {"municipal-heritage": "文化財", "municipal-tourism": "観光施設", "municipal-park": "公園"}
# Japan, for a position that is on land at all; a row whose 緯度 and 経度 are the wrong way round is read turned.
LAT, LON = (20.0, 46.0), (122.0, 154.0)

# The columns, by their names without spaces or `_` (the versions write 名称_通称 and 名称通称, 料金（基本） and 料金(基本)).
COLUMNS: dict[str, tuple[str, ...]] = {
    "name": ("名称",),
    "alias": ("名称通称",),
    "lat": ("緯度", "latitude"),
    "lon": ("経度", "longitude"),
    "description": ("説明",),
    "abstract": ("概要",),
    "class": ("文化財分類",),
    "publisher": ("地方公共団体名",),
    "prefecture": ("所在地都道府県", "都道府県名"),
    "city": ("所在地市区町村", "市区町村名"),
}
# Columns found by how their names begin: the versions write 面積[㎡], 面積（㎡）, 開設年, 開設年月日 (F-27).
PREFIX_COLUMNS = {"area": "面積", "opened": "開設"}
REQUIRED = {
    "municipal-heritage": ("name", "lat", "lon"), "municipal-tourism": ("name", "lat", "lon", "description"),
    "municipal-park": ("name", "lat", "lon"),
}
# A park's list may have no description: what it was opened and how large it is tell enough (F-27).
NEEDS_TEXT = {"municipal-heritage", "municipal-tourism"}
YEAR = re.compile(r"(1[89]\d\d|20\d\d)")
NUMBER = re.compile(r"\d+(?:\.\d+)?")
TAIL = re.compile(r"(?:の碑|之碑|碑|跡地|跡|址)$")
NONE = {f"{v}。" for v in er.NONE if v}
CONTACT = re.compile(f"{wp.URL.pattern}|{wp.MAIL.pattern}|{wp.PHONE.pattern}|問い?合わ?せ|TEL|電話")


def column(name: str) -> str:
    return re.sub(r"[\s_]", "", er.norm(name).strip('"')).lower()


def license_of(pkg: dict) -> str | None:
    """The license as the `refs` entries name it (as the events layer does), or None when it isn't known to be
    CC BY, CC0 or the 公共データ利用規約 (F-10)."""
    found = ev.license_of(pkg)
    if found is None:  # not one the batch may use (non-commercial, no derivatives, share-alike, unknown)
        return None
    v = f"{pkg.get('license_id') or ''} {pkg.get('license_title') or ''}".lower()
    if re.search(r"cc0|cc-zero|public domain", v):
        return "CC0-1.0"
    if re.search(r"by[- ]?4|by-40|4\.0", v):
        return "CC-BY-4.0"
    if re.search(r"by-21|2\.1", v):
        return "CC-BY-2.1-JP"
    return found  # CC-BY (a CC BY without its version) or PDL-1.0


# ---- the catalogs (F-6, F-10) ----


@dataclass
class Dataset:
    url: str
    source: str
    title: str
    publisher: str
    page: str
    license: str
    catalog: str

    def to_json(self) -> dict:
        return self.__dict__.copy()


def discover(catalog: dict, source: str, get: ev.Get, skipped: Counter) -> list[Dataset]:
    """The CSVs of the datasets whose titles have the source's word, in one catalog."""
    word = SOURCES[source]
    site = catalog["api"].split("/api/3/")[0]
    found: dict[str, Dataset] = {}
    start = 0
    while True:
        query = urllib.parse.urlencode({"q": f"title:{word}", "rows": PAGE, "start": start})
        r = get(f"{catalog['api']}?{query}")
        if r.status != 200:
            raise IOError(f"{catalog['name']}: HTTP {r.status}")
        result = json.loads(r.body)["result"]
        for pkg in result["results"]:
            if word not in (pkg.get("title") or ""):
                continue
            lic = license_of(pkg)
            if lic is None:
                skipped[f"{source}:license"] += 1
                continue
            for res in pkg.get("resources", []):
                url = res.get("url") or ""
                if url.startswith("http") and ((res.get("format") or "").upper() == "CSV" or url.lower().endswith(".csv")):
                    found.setdefault(url, Dataset(
                        url, source, pkg.get("title", ""), (pkg.get("organization") or {}).get("title", ""),
                        f"{site}/dataset/{pkg.get('name', '')}", lic, catalog["name"],
                    ))
        start += PAGE
        if start >= result.get("count", 0) or not result["results"]:
            return list(found.values())


# ---- the rows (F-7, F-9) ----


def read_rows(text: str, source: str) -> list[dict[str, str]] | None:
    """The rows by the keys of `COLUMNS`; None when the header isn't a list of the standard shape."""
    reader = csv.reader(io.StringIO(text, newline=""))
    try:
        header = [column(h) for h in next(reader)]
    except (StopIteration, csv.Error):
        return None
    where = {key: next((header.index(column(n)) for n in names if column(n) in header), None) for key, names in COLUMNS.items()}
    where |= {key: next((i for i, h in enumerate(header) if h.startswith(column(p))), None) for key, p in PREFIX_COLUMNS.items()}
    if any(where[k] is None for k in REQUIRED[source]):
        return None
    if source in NEEDS_TEXT and where["description"] is None and where["abstract"] is None:
        return None
    rows = []
    for cells in reader:
        if any(c.strip() for c in cells):
            rows.append({k: er.norm(cells[i]) if i is not None and i < len(cells) else "" for k, i in where.items()})
    return rows


def position(row: dict[str, str]) -> tuple[float, float] | None:
    try:
        lat, lon = float(row["lat"]), float(row["lon"])
    except ValueError:
        return None
    if LON[0] <= lat <= LON[1] and LAT[0] <= lon <= LAT[1]:
        lat, lon = lon, lat
    return (lat, lon) if LAT[0] <= lat <= LAT[1] and LON[0] <= lon <= LON[1] else None


def sentence(s: str) -> str:
    """A text with `;` (some lists' line breaks) as sentence ends, ending with one, without the sentences that
    tell how to reach someone (a phone number, an address, a page: F-9 as F-3)."""
    s = re.sub(r"<[^>]*>", "", s)  # some lists keep the links of their pages: the words stay, the tags go
    s = re.sub(r"\s*[;；]\s*", "。", s.replace("\r", "\n"))
    kept = [x for x in re.split(r"(?<=[。！？!?])", s) if x.strip() and not CONTACT.search(x)]
    s = re.sub(r"。+", "。", wp.clean("".join(kept))).strip("。 ")
    return f"{s}。" if s and s[-1] not in "。！？!?" else s


def park_facts(row: dict[str, str]) -> str:
    """「開設 1931年。面積 12,000 平方メートル。」 of a park's row, what of it the row has (F-27)."""
    out = ""
    if (y := YEAR.search(row.get("opened", ""))) is not None:
        out += f"開設 {y.group(1)}年。"
    if (n := NUMBER.search(row.get("area", "").replace(",", ""))) is not None and float(n.group(0)) > 0:
        out += f"面積 {round(float(n.group(0))):,} 平方メートル。"
    return out


def text_of(row: dict[str, str], source: str) -> str | None:
    """The entry's text: the description (the heritage's 概要 and 説明 joined), its class in front, cut at 300 (F-9);
    a park's opening and size before its description (F-27)."""
    if source == "municipal-park":
        description = sentence(row.get("description", ""))
        body = park_facts(row) + (description if description not in NONE else "")
        return wp.cut(body, LIMIT) if len(body) >= wp.MIN_CHARS else None
    parts = [sentence(row.get(k, "")) for k in (("abstract", "description") if source == "municipal-heritage" else ("description",))]
    parts = [p for p in parts if p and p not in NONE]
    if len(parts) == 2 and (parts[0] in parts[1] or parts[1] in parts[0]):
        parts = [max(parts, key=len)]
    body = "".join(parts)
    if len(body) < wp.MIN_CHARS:
        return None
    klass = sentence(row.get("class", "")) if source == "municipal-heritage" else ""
    return wp.cut(f"{klass}{body}" if klass and klass.rstrip("。") not in body[:40] else body, LIMIT)


def name_keys(*names: str) -> set[str]:
    """A name for the comparison with the spots' (REQ-LOCAL-EVENTS F-14), with 跡・碑 and the like taken off (F-8)."""
    out = set()
    for n in names:
        if k := ev.venue_key(n):
            out.add(TAIL.sub("", k) or k)
    return out


# ---- what is kept between weeks ----


@dataclass
class State:
    datasets: dict[str, dict] = field(default_factory=dict)  # url -> Dataset fields
    lists: dict[str, dict] = field(default_factory=dict)  # url -> etag, lastModified, text, retrieved, staleRuns

    def to_json(self) -> bytes:
        return gzip.compress(json.dumps({"datasets": self.datasets, "lists": self.lists}, ensure_ascii=False).encode(), mtime=0)

    @classmethod
    def from_json(cls, data: bytes | None) -> "State":
        if not data:
            return cls()
        d = json.loads(gzip.decompress(data))
        return cls(d.get("datasets", {}), d.get("lists", {}))


@dataclass
class Report:
    datasets: int = 0
    rows: Counter = field(default_factory=Counter)
    skipped: Counter = field(default_factory=Counter)
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {"datasets": self.datasets, "rows": dict(sorted(self.rows.items())), "skipped": dict(sorted(self.skipped.items())), "errors": self.errors}


@dataclass
class Item:
    dataset: Dataset
    keys: set[str]
    lat: float
    lon: float
    text: str
    publisher: str
    retrieved: str


@dataclass
class Collected:
    items: list[Item]
    state: State
    report: Report


def collect(config: dict, state: State, get: ev.Get, today: date | None = None, prefectures: "set[int] | None" = None) -> Collected:
    """Steps F-6, F-7, F-9 and F-10: everything that needs the network, before the spots are read. With [prefectures]
    (development's), only the lists whose publisher is in one of them."""
    today = today or datetime.now(ev.JST).date()
    report = Report()
    blocked = set(config.get("refs_blocked", []))
    datasets: dict[str, Dataset] = {}
    for catalog in config["catalogs"]:
        for source in SOURCES:
            try:
                for d in discover(catalog, source, get, report.skipped):
                    datasets.setdefault(d.url, d)
            except Exception as e:  # noqa: BLE001 - one catalog's failure keeps its lists of last week
                report.errors.append(f"catalog {catalog['name']} {source}: {e}")
                for url, d in state.datasets.items():
                    if d.get("catalog") == catalog["name"] and d.get("source") == source:
                        datasets.setdefault(url, Dataset(**d))
    new_state = State()
    items: list[Item] = []
    todo = sorted((u, d) for u, d in datasets.items() if u not in blocked and d.page not in blocked and ev.in_prefectures(d.publisher, prefectures))
    report.datasets = len(todo)
    ev.log({"event": "refs_municipal_lists", "lists": len(todo)})
    for url, d in todo:
        new_state.datasets[url] = d.to_json()
        fetched = _fetch(url, state.lists.get(url), new_state, get, report, today)
        if fetched is None:
            continue
        text, retrieved = fetched
        try:
            rows = read_rows(text, d.source)
        except csv.Error as e:  # a broken file is skipped, not the others
            report.errors.append(f"list {url}: {e}")
            rows = None
        if rows is None:
            report.skipped[f"{d.source}:not_standard"] += 1
            new_state.lists.pop(url, None)
            continue
        for row in rows:
            counts = report.rows
            counts[f"{d.source}:read"] += 1
            if not row["name"]:
                counts[f"{d.source}:no_name"] += 1
                continue
            if (p := position(row)) is None:
                counts[f"{d.source}:no_position"] += 1
                continue
            if (t := text_of(row, d.source)) is None:
                counts[f"{d.source}:short"] += 1
                continue
            publisher = row["publisher"] or (row["prefecture"] + row["city"]) or d.publisher
            items.append(Item(d, name_keys(row["name"], row.get("alias", "")), p[0], p[1], t, publisher, retrieved))
    return Collected(items, new_state, report)


def _fetch(url: str, kept: dict | None, new_state: State, get: ev.Get, report: Report, today: date) -> tuple[str, str] | None:
    """The list's text and the day it was fetched: fetched, kept when unchanged (304), or kept once more when it can't be."""
    kept = kept or {}
    try:
        r = get(url, etag=kept.get("etag"), last_modified=kept.get("lastModified"))
    except Exception as e:  # noqa: BLE001
        r = ev.Response(0)
        report.errors.append(f"list {url}: {e}")
    if r.status == 304 and "text" in kept:
        new_state.lists[url] = {**kept, "staleRuns": 0}
        return kept["text"], kept["retrieved"]
    if r.status == 200:
        text = er.decode(r.body)
        retrieved = kept["retrieved"] if kept.get("text") == text else today.isoformat()
        new_state.lists[url] = {"etag": r.etag, "lastModified": r.last_modified, "text": text, "retrieved": retrieved, "staleRuns": 0}
        return text, retrieved
    report.skipped["fetch_failed"] += 1
    if "text" in kept and kept.get("staleRuns", 0) < 1:
        new_state.lists[url] = {**kept, "staleRuns": kept.get("staleRuns", 0) + 1}
        return kept["text"], kept["retrieved"]
    return None


# ---- tying the rows to the spots (F-8) ----


Spot = tuple[str, float, float, set[str]]  # id, position, name keys


def match(collected: Collected, spots: list[Spot]) -> dict[str, list[dict]]:
    """Each spot's entries (the heritage first, one of each source), for the rows with exactly one spot of the
    same name within 200 m; the rows tied to none or to more than one are counted."""
    by_key: dict[str, list[tuple[str, float, float]]] = defaultdict(list)
    for sid, lat, lon, keys in spots:
        for k in keys:
            by_key[k].append((sid, lat, lon))
    chosen: dict[tuple[str, str], Item] = {}
    counts = collected.report.rows
    for item in collected.items:
        near = {sid for k in item.keys for sid, lat, lon in by_key.get(k, ()) if ev.distance_m((item.lat, item.lon), (lat, lon)) <= NEAR_M}
        source = item.dataset.source
        if not near:
            counts[f"{source}:no_spot"] += 1
            continue
        if len(near) > 1:
            counts[f"{source}:two_spots"] += 1
            continue
        key = (near.pop(), source)
        old = chosen.get(key)
        if old is None or (len(item.text), item.dataset.url) > (len(old.text), old.dataset.url):
            chosen[key] = item
        counts[f"{source}:matched"] += 1
    out: dict[str, list[dict]] = defaultdict(list)
    for (sid, source), item in sorted(chosen.items(), key=lambda kv: (kv[0][0], list(SOURCES).index(kv[0][1]))):
        d = item.dataset
        out[sid].append({
            "source": source, "part": "summary", "text": item.text, "title": d.title, "publisher": item.publisher,
            "url": d.page, "license": d.license, "retrieved": item.retrieved,
        })
    return dict(out)


def spot_keys(tags: dict) -> set[str]:
    return name_keys(*(tags.get(k, "") for k in ("name", "name:ja", "alt_name", "official_name")))


Collect = Callable[[], Collected]
