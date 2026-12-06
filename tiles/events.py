"""The local events layer of the spot tiles (platform REQ-LOCAL-EVENTS, API-SPOT-TILES「催しの層」).

Runs inside the weekly batch, while the extract is read (D-13, F-6a):

1. `collect`: finds the event lists in the catalogs (CKAN, F-1〜F-5), fetches each CSV politely
   with its last ETag (F-6), keeps the rows in the next 30 days that someone passing by can drop
   in on (F-7〜F-12), and fetches the 位置参照情報 of their prefectures (F-15a)
2. `locate`: once the spots are read, gives each row a position (F-13〜F-16) and merges the same
   event found twice (F-20)
3. `layer`: the events of each tile (F-17, F-18)

What was fetched is kept (`State`) in the bucket under `_state/`, for the ETags and for a list
that can't be fetched next time (used once more, F-6). Nothing here stops the spot tiles: the
caller keeps last week's events layer when this fails (F-6b).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import math
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Callable

import event_rows as er
import isj

USER_AGENT = "yorisoi-spot-tiles/1 (weekly batch; local events; https://github.com/duwenji/yorisoi-platform)"
JST = timezone(timedelta(hours=9))
DAYS = 30
GAP_S = 1.0
TIMEOUT_S = 60
PAGE = 100
SAME_PLACE_M = 200.0
MAX_SUMMARY, MAX_CONDITIONS = 120, 80
STALE_DAYS = 365
MULTI_VENUE = re.compile(r"ほか|他|各所|周辺一帯")


# ---- talking to the catalogs and the municipalities' servers (N-6) ----


@dataclass
class Response:
    status: int
    body: bytes = b""
    etag: str | None = None
    last_modified: str | None = None


class Http:
    """One request at a time to each host, a second apart, with the batch's User-Agent (N-6)."""

    def __init__(self, gap_s: float = GAP_S, sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic):
        self.gap_s, self.sleep, self.clock = gap_s, sleep, clock
        self.last: dict[str, float] = {}

    def get(self, url: str, etag: str | None = None, last_modified: str | None = None, method: str = "GET") -> Response:
        host = urllib.parse.urlsplit(url).netloc
        if host in self.last:
            wait = self.last[host] + self.gap_s - self.clock()
            if wait > 0:
                self.sleep(wait)
        headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"}
        if etag:
            headers["If-None-Match"] = etag
        if last_modified:
            headers["If-Modified-Since"] = last_modified
        request = urllib.request.Request(_quote(url), headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_S) as r:
                body = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                return Response(r.status, body, r.headers.get("ETag"), r.headers.get("Last-Modified"))
        except urllib.error.HTTPError as e:
            return Response(e.code)
        finally:
            self.last[host] = self.clock()


def _quote(url: str) -> str:
    """Japanese in a path or query (CKAN keeps file names as they were uploaded) sent percent-encoded."""
    parts = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit(parts._replace(path=urllib.parse.quote(parts.path, safe="/%:@"), query=urllib.parse.quote(parts.query, safe="=&%:/?+,")))


Get = Callable[..., Response]


# ---- the catalogs (F-1〜F-5) ----


@dataclass
class Dataset:
    """One CSV of an event list, and the dataset it belongs to."""

    url: str
    dataset_id: str
    title: str
    publisher: str
    page: str
    license: str
    catalog: str

    def to_json(self) -> dict:
        return self.__dict__.copy()


def license_of(pkg: dict) -> str | None:
    """The license as the tiles name it, or None when the batch may not use the data (F-4)."""
    v = f"{pkg.get('license_id') or ''} {pkg.get('license_title') or ''}".lower()
    if re.search(r"nc|noncommercial|non-commercial|nd\b|-nd|noderiv|no deriv|sa\b|-sa|sharealike|share-alike|非営利|改変禁止|継承", v):
        return None
    if re.search(r"cc0|cc-zero|zero|public domain", v):
        return "CC0-1.0"
    if re.search(r"pdl|public data license|公共データ利用規約", v):
        return "PDL-1.0"
    if re.search(r"by[- ]?4|attribution 4\.0|表示 ?4\.0|cc-by-4", v):
        return "CC-BY-4.0"
    if re.search(r"2\.1", v) and re.search(r"by|attribution|表示", v):
        return "CC-BY-2.1-JP"
    if re.search(r"cc-by|creative commons attribution|クリエイティブ・コモンズ ?表示|cc by", v):
        return "CC-BY"
    return None


def updated(res: dict, pkg: dict) -> date | None:
    """When the CSV last changed, as the catalog says (the resource's dates, else the dataset's)."""
    for v in (res.get("last_modified"), res.get("metadata_modified"), res.get("created"), pkg.get("metadata_modified")):
        if v:
            try:
                return date.fromisoformat(str(v)[:10])
            except ValueError:
                continue
    return None


def discover(catalog: dict, get: Get, today: date | None = None) -> list[Dataset]:
    """The CSVs of the datasets whose titles say イベント (F-2), in one catalog, but not the ones
    unchanged for more than a year: a past year's list has no event in the next 30 days."""
    site = catalog["api"].split("/api/3/")[0]
    found: dict[str, Dataset] = {}
    start = 0
    while True:
        query = urllib.parse.urlencode({"q": catalog.get("q", "イベント"), "rows": PAGE, "start": start})
        r = get(f"{catalog['api']}?{query}")
        if r.status != 200:
            raise IOError(f"{catalog['name']}: HTTP {r.status}")
        result = json.loads(r.body)["result"]
        for pkg in result["results"]:
            if "イベント" not in (pkg.get("title") or ""):
                continue
            lic = license_of(pkg)
            if lic is None:  # F-4: not a license the batch may use
                continue
            for res in pkg.get("resources", []):
                url = res.get("url") or ""
                if not url.startswith("http") or not ((res.get("format") or "").upper() == "CSV" or url.lower().endswith(".csv")):
                    continue
                if today and (when := updated(res, pkg)) and (today - when).days > STALE_DAYS:
                    continue
                found.setdefault(url, Dataset(
                    url, pkg.get("id", ""), pkg.get("title", ""), (pkg.get("organization") or {}).get("title", ""),
                    f"{site}/dataset/{pkg.get('name', '')}", lic, catalog["name"],
                ))
        start += PAGE
        if start >= result.get("count", 0) or not result["results"]:
            return list(found.values())


# ---- what is kept between weeks ----


@dataclass
class State:
    datasets: dict[str, dict] = field(default_factory=dict)  # url -> Dataset fields + firstSeen
    lists: dict[str, dict] = field(default_factory=dict)  # url -> etag, lastModified, text, staleRuns

    def to_json(self) -> bytes:
        return gzip.compress(json.dumps({"datasets": self.datasets, "lists": self.lists}, ensure_ascii=False).encode(), mtime=0)

    @classmethod
    def from_json(cls, data: bytes | None) -> "State":
        if not data:
            return cls()
        d = json.loads(gzip.decompress(data))
        return cls(d.get("datasets", {}), d.get("lists", {}))


# ---- collecting ----


@dataclass
class Candidate:
    dataset: Dataset
    row: er.Row
    start: date
    end: date
    reason: str


@dataclass
class Report:
    """What the operator reads each week (F-21, F-22)."""

    datasets: dict[str, Counter] = field(default_factory=lambda: defaultdict(Counter))
    words: Counter = field(default_factory=Counter)
    errors: list[str] = field(default_factory=list)
    new: list[str] = field(default_factory=list)
    isj: dict = field(default_factory=dict)

    def as_dict(self) -> dict:
        return {
            "datasets": {k: dict(v) for k, v in sorted(self.datasets.items())},
            "words": dict(self.words.most_common()),
            "errors": self.errors,
            "new": self.new,
            "isj": self.isj,
        }


@dataclass
class Collected:
    candidates: list[Candidate]
    prefectures: dict[int, isj.Prefecture]
    state: State
    report: Report
    today: date
    sources: dict[str, Dataset]
    isj_files: list[str]


def log(line: dict) -> None:
    print(json.dumps(line, ensure_ascii=False), flush=True)


def collect(
    config: dict, state: State, get: Get, isj_store: "IsjStore", today: date | None = None, prefectures: "set[int] | None" = None,
) -> Collected:
    """Steps F-1〜F-12 and F-15a: everything that needs the network, before the spots are read. With [prefectures]
    (development's), only the lists whose publisher is in one of them."""
    today = today or datetime.now(JST).date()
    until = today + timedelta(days=DAYS)
    report = Report()
    blocked = {b.get("url") or b.get("id") for b in config.get("blocked", [])}
    words = er.Words(config["exclude_words"], config["keep_words"])

    # F-1, F-2, F-4, F-5: the candidates of every catalog; a catalog that doesn't answer keeps last week's.
    datasets: dict[str, Dataset] = {}
    for catalog in config["catalogs"]:
        try:
            for d in discover(catalog, get, today):
                datasets.setdefault(d.url, d)
        except Exception as e:  # noqa: BLE001 - one catalog's failure must not stop the others
            report.errors.append(f"catalog {catalog['name']}: {e}")
            for url, d in state.datasets.items():
                if d.get("catalog") == catalog["name"]:
                    datasets.setdefault(url, Dataset(**{k: d[k] for k in Dataset.__dataclass_fields__}))
    new_state = State()
    candidates: list[Candidate] = []
    sources: dict[str, Dataset] = {}
    todo = sorted(
        (url, d) for url, d in datasets.items()
        if url not in blocked and d.dataset_id not in blocked and in_prefectures(d.publisher, prefectures)
    )
    log({"event": "events_lists", "lists": len(todo)})
    for done, (url, d) in enumerate(todo, start=1):
        if done % 50 == 0:
            log({"event": "events_progress", "done": done, "of": len(todo)})
        seen = state.datasets.get(url, {}).get("firstSeen")
        new_state.datasets[url] = {**d.to_json(), "firstSeen": seen or today.isoformat()}
        text = _fetch_list(url, state.lists.get(url), new_state, get, report)
        if text is None:
            continue
        table = er.read_csv(text.encode("utf-8"))
        counts = report.datasets[url]
        if not table.has_required:  # F-3: not an event list in the standard shape
            counts["not_standard"] += 1
            new_state.lists.pop(url, None)
            continue
        if not seen:
            report.new.append(url)
        for row in table.rows:
            counts["read"] += 1
            days = er.dates(row)
            if days is None:
                counts["no_date"] += 1
                continue
            if days[1] < today or days[0] > until:
                counts["out_of_window"] += 1
                continue
            keep, why = er.judge(row, words)
            report.words[why] += 1
            if not keep:
                counts["kind"] += 1
                continue
            candidates.append(Candidate(d, row, days[0], days[1], why))
            sources[url] = d

    # F-15a: the 位置参照情報 of the prefectures the candidates are in.
    prefs: dict[int, isj.Prefecture] = {}
    files: list[str] = []
    wanted = sorted({p for c in candidates if (p := _prefecture(c.row))})
    for p in wanted:
        try:
            pref, names = isj_store.prefecture(p)
            prefs[p] = pref
            files += names
        except Exception as e:  # noqa: BLE001
            report.errors.append(f"isj {p:02d}: {e}")
    report.isj = isj_store.report()
    return Collected(candidates, prefs, new_state, report, today, sources, files)


def _fetch_list(url: str, kept: dict | None, new_state: State, get: Get, report: Report) -> str | None:
    """The list's text: fetched, or kept when unchanged (304), or kept once more when it can't be fetched (F-6)."""
    kept = kept or {}
    try:
        r = get(url, etag=kept.get("etag"), last_modified=kept.get("lastModified"))
    except Exception as e:  # noqa: BLE001
        r = Response(0)
        report.errors.append(f"list {url}: {e}")
    if r.status == 304 and "text" in kept:
        new_state.lists[url] = {**kept, "staleRuns": 0}
        return kept["text"]
    if r.status == 200:
        text = er.decode(r.body)
        new_state.lists[url] = {"etag": r.etag, "lastModified": r.last_modified, "text": text, "staleRuns": 0}
        return text
    report.datasets[url]["fetch_failed"] += 1
    if "text" in kept and kept.get("staleRuns", 0) < 1:
        new_state.lists[url] = {**kept, "staleRuns": kept.get("staleRuns", 0) + 1}
        return kept["text"]
    return None


def _code5(row: er.Row) -> str | None:
    code = re.sub(r"\D", "", er.norm(row.get("code")))
    return code[:5] if len(code) in (5, 6) else None


def in_prefectures(publisher: str, prefectures: "set[int] | None") -> bool:
    """Whether a list's publisher is in one of [prefectures]; any is when there are none (production's whole Japan)."""
    return prefectures is None or isj.prefecture_of(publisher or "") in prefectures


def _prefecture(row: er.Row) -> int | None:
    if code := _code5(row):
        return int(code[:2])
    return isj.prefecture_of(row.get("address")) or isj.prefecture_of(row.get("prefecture"))


# ---- the 位置参照情報, kept in the bucket ----


class IsjStore:
    """Each prefecture's two zips, fetched once per version and kept (F-15a); tells when a next version is out."""

    def __init__(self, versions: dict[str, str], load: Callable[[str], bytes | None], save: Callable[[str, bytes], None], get: Get):
        self.versions, self.load, self.save, self.get = versions, load, save, get
        self.next_versions: dict[str, str] = {}

    def zip(self, kind: str, pref: int) -> bytes | None:
        version = self.versions[kind]
        key = f"{kind}/{version}/{pref:02d}.zip"
        if (data := self.load(key)) is not None:
            return data
        r = self.get(isj.URL.format(version=version, pref=pref))
        if r.status == 404 and kind == "gaiku":
            return None  # no city planning area
        if r.status != 200:
            raise IOError(f"{kind} {version}: HTTP {r.status}")
        self.save(key, r.body)
        return r.body

    def prefecture(self, pref: int) -> tuple[isj.Prefecture, list[str]]:
        gaiku, oaza = self.zip("gaiku", pref), self.zip("oaza", pref)
        if oaza is None:
            raise IOError("no 大字・町丁目 data")
        names = [f"{isj.ATTRIBUTION['oaza']}（{isj.data_year(oaza)}年、{pref:02d}000-{self.versions['oaza']}.zip）"]
        if gaiku:
            names.insert(0, f"{isj.ATTRIBUTION['gaiku']}（{isj.data_year(gaiku)}年、{pref:02d}000-{self.versions['gaiku']}.zip）")
        return isj.read(pref, gaiku, oaza), names

    def report(self) -> dict:
        """The versions used, and a next one when MLIT has put it out (the operator moves to it)."""
        out = {"versions": dict(self.versions)}
        for kind, version in self.versions.items():
            m = re.fullmatch(r"(\d+)\.0([a-z])", version)
            if not m:
                continue
            following = f"{int(m[1]) + 1}.0{m[2]}"
            try:
                if self.get(isj.URL.format(version=following, pref=13), method="HEAD").status == 200:
                    out.setdefault("next", {})[kind] = following
            except Exception:  # noqa: BLE001
                pass
        return out


# ---- positions (F-13〜F-16, F-20) ----


@dataclass
class Event:
    id: str
    name: str
    start: date
    end: date
    venue: str
    lat: float
    lon: float
    precision: str
    area: str | None
    row: er.Row
    dataset: Dataset
    publisher: str


PREFIXES = re.compile(r"^(市立|町立|村立|区立|県立|都立|府立|道立|国立)")


def venue_key(name: str) -> str:
    """A venue's name for the comparison with the spots' (F-14): no spaces, brackets or 市立 and the like."""
    v = unicodedata.normalize("NFKC", name or "")
    v = re.sub(r"[\(（\[［【].*?[\)）\]］】]", "", v)
    v = re.sub(r"\s+", "", v)
    return PREFIXES.sub("", v)


def distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * isj.M_PER_DEG, (a[1] - b[1]) * isj.M_PER_DEG * k)


def inside(p: tuple[float, float], bounds: tuple[float, float, float, float] | None) -> bool:
    return bounds is not None and bounds[0] <= p[0] <= bounds[2] and bounds[1] <= p[1] <= bounds[3]


def locate(collected: Collected, spots: dict[str, list[tuple[float, float]]]) -> list[Event]:
    """Each candidate's position, or none; [spots] are the spots' and facilities' names (as `venue_key`) and positions."""
    report = collected.report
    out: list[Event] = []
    for c in collected.candidates:
        row, counts = c.row, report.datasets[c.dataset.url]
        pref = collected.prefectures.get(_prefecture(row) or 0)
        code = _code5(row)
        address = row.get("address")
        if pref and not code and address and (found := pref.city_of(address, None)):
            code = found[0]
        bounds = pref.city_bounds(code) if pref and code else None
        place: tuple[float, float, str, str | None] | None = None
        # F-13: the list's own position, when it is in the municipality.
        try:
            lat, lon = float(er.norm(row.get("lat"))), float(er.norm(row.get("lon")))
            if inside((lat, lon), bounds):
                place = (lat, lon, "point", None)
        except ValueError:
            pass
        # F-14: a spot of the same name in the municipality, only one.
        if place is None and bounds:
            here = [p for p in spots.get(venue_key(row.get("venue")), []) if inside(p, bounds)]
            if here and all(distance_m(here[0], p) <= SAME_PLACE_M for p in here):
                place = (here[0][0], here[0][1], "point", None)
        # F-15: the address.
        match = pref.locate(address, code) if pref and address else None
        if place is None and match:
            place = (match.lat, match.lon, match.precision, match.area if match.precision == "area" else None)
        if place is None:
            counts["no_place"] += 1
            continue
        lat, lon, precision, area = place
        # F-16: more than one venue.
        if MULTI_VENUE.search(row.get("venue")) or re.search(r"[、,・／/].*\d", address or ""):
            precision = "area"
            area = area or (match.area if match else None) or (pref and code and _city_name(pref, code))
            if not area:
                counts["no_place"] += 1
                continue
        code6 = (code + isj.check_digit(code)) if code else "000000"
        publisher = er.norm(row.get("publisher")) or (er.norm(row.get("prefecture")) + er.norm(row.get("city"))) or c.dataset.publisher
        ident = er.norm(row.get("id")) if row.has_id_column and row.present("id") and ":" not in row.get("id") else None
        if not ident:
            ident = "h:" + hashlib.sha256(f"{er.norm(row.get('name'))}|{c.start}|{round(lat, 5)}|{round(lon, 5)}".encode()).hexdigest()[:16]
        venue = er.norm(row.get("venue")) or area or (match.area if match else "") or publisher
        counts["kept"] += 1
        out.append(Event(f"{code6}:{ident}", er.norm(row.get("name")), c.start, c.end, venue, lat, lon, precision, area, row, c.dataset, publisher))
    return merge(out)


def _city_name(pref: isj.Prefecture, code: str) -> str | None:
    return next((o.city for o in pref.oaza if o.city_code == code), None)


def merge(events: list[Event]) -> list[Event]:
    """The same event in two rows or lists (same name and first day, within 200 m) once, a point first (F-20)."""
    out: list[Event] = []
    for e in sorted(events, key=lambda e: (e.precision != "point", e.id)):
        if any(o.name == e.name and o.start == e.start and distance_m((o.lat, o.lon), (e.lat, e.lon)) <= SAME_PLACE_M for o in out):
            continue
        out.append(e)
    return out


# ---- the layer (F-17〜F-19) ----


def _cut(s: str, n: int) -> str:
    return s if len(s) <= n else s[: n - 1] + "…"


def as_tile_event(e: Event) -> dict:
    row = e.row
    out: dict = {"id": e.id, "name": e.name, "startDate": e.start.isoformat(), "endDate": e.end.isoformat()}
    for key, field_ in (("startTime", "start_time"), ("endTime", "end_time")):
        if t := er.parse_time(row.get(field_)):
            out[key] = t
    out.update({"venue": e.venue, "lat": round(e.lat, 5), "lon": round(e.lon, 5), "precision": e.precision})
    if e.precision == "area":
        out["area"] = e.area
    summary = er.norm(row.get("abstract")) if row.present("abstract") else er.norm(row.get("description")) if row.present("description") else ""
    if summary:
        out["summary"] = _cut(summary, MAX_SUMMARY)
    conditions = "。".join(er.norm(row.get(k)).rstrip("。") for k in ("conditions", "remarks") if row.present(k))
    if conditions:
        out["conditions"] = _cut(conditions, MAX_CONDITIONS)
    url = next((er.norm(row.get(k)) for k in ("url", "contents_url") if er.norm(row.get(k)).startswith(("http://", "https://"))), None)
    if url:
        out["url"] = url
    out["source"] = {"publisher": e.publisher, "dataset": e.dataset.page, "license": e.dataset.license}
    return out


def layer(events: list[Event], encode: Callable[[float, float], str]) -> dict[str, list[dict]]:
    """The events of each tile, by first day and name (F-17)."""
    tiles: dict[str, list[dict]] = defaultdict(list)
    for e in sorted(events, key=lambda e: (e.start, e.name, e.id)):
        tiles[encode(e.lat, e.lon)].append(as_tile_event(e))
    return dict(tiles)


def window(today: date) -> tuple[str, str]:
    return today.isoformat(), (today + timedelta(days=DAYS)).isoformat()
