"""Makes the operator's spot tiles (platform API-SPOT-TILES) from an OpenStreetMap extract.

    python make_tiles.py <filtered.osm.pbf> <area.poly> <out dir> [--timestamp <ISO 8601>]

The extract is the one `build.sh` cuts out with `osmium tags-filter` (the members of relations
kept). Writes `v1/base/<geohash>.json`, `v1/shops/<geohash>.json` and `v1/errands/<geohash>.json` for every
geohash of 5 characters that the area's polygon reaches, even empty ones (API-SPOT-TILES ST-3), and
`manifest.json`: each tile's content hash (without its times) and the counts, for `publish.py`.

With `--wikidata-state` (a file, or `s3://<bucket>/<key>`), the spots also get their Wikidata
values (platform REQ-WIKIDATA, `wikidata.py`), fetched while the extract is read; what was fetched
is kept there for next week.

With `--events-state` (and `--events-config`, `--isj-cache`), the local events layer is made too
(platform REQ-LOCAL-EVENTS, `events.py`): `v1/events/<geohash>.json` for the tiles that have
events, collected while the extract is read. When that fails, the manifest says so and has no
`eventTiles`, and `publish.py` leaves last week's events layer as it was (F-6b).

With `--places-state` (and `--isj-cache`), the base tiles get the towns' readings `places` (platform
API-SPOT-TILES「町名の読み」, `places.py`), made while the extract is read. When they can't be made,
last week's (kept there) stay, so the base tiles don't change for that.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import osmium
import shapely
from shapely.geometry import LineString, MultiPolygon, Polygon, box
from shapely.prepared import prep

import events as ev
import boards as bd
import municipal as mu
import geosearch as gs
import places as pl
import refs as rf
import wikidata as wd
import wikipedia as wp

PRECISION = 5
BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
# A geohash of 5 characters is 13 bits of longitude and 12 of latitude.
CELL_LON = 360 / 2**13
CELL_LAT = 180 / 2**12
M_PER_DEG = 111_320.0
SIMPLIFY_M = 5.0

FORMAT = "yorisoi-spot-tile"
VERSION = 1
LICENSE = "ODbL-1.0"
ATTRIBUTION = "© OpenStreetMap contributors"

# ---- what goes in a tile (API-SPOT-TILES「抜き出しの条件」; kit-geo OverpassClient.query) ----

SPOT_TOURISM = {"attraction", "museum", "viewpoint", "artwork", "gallery"}
SPOT_LEISURE = {"park", "garden"}
SPOT_NATURAL = {"tree", "peak", "spring", "water", "beach"}
VENDING_EXCLUDED = re.compile("ticket|parking|cigarette|excrement|condom|newspaper|fuel|photo")
# Offices for adult entertainment are tagged as tourist information too: told apart by an age limit on some and by
# these words in their names (kit-geo FacilityKind.TOURIST_INFO, API-SPOT-TILES「施設の種類」).
ADULT_OFFICE = re.compile("無料案内所|無料情報館|優良店")
SHOP_VALUES = {
    "sweets": {"confectionery", "pastry", "bakery", "chocolate"},
    "food_shop": {"deli", "tea", "coffee", "alcohol", "wine", "seafood", "butcher", "greengrocer", "cheese", "spices", "tofu", "rice"},
    "crafts": {"craft", "gift", "antiques", "art"},
    "shop": {
        "books", "second_hand", "stationery", "fabric", "clothes", "shoes", "bag", "jewelry", "leather",
        "musical_instrument", "music", "toys", "florist", "kitchen", "interior_decoration",
    },
}


# The places a request can be for (platform REQ-REQUESTS F-4, API-SPOT-TILES「用事の層」; kit-requests RequestKind):
# places to eat, cafes, groceries, shops and stations, chains too (D-5), named. Told apart from `classify`, so the base
# and shops layers don't change for them.
ERRAND_AMENITY = {"restaurant", "fast_food", "food_court", "cafe", "ice_cream", "pharmacy"}
ERRAND_SHOP = (
    {"confectionery", "pastry", "bakery", "supermarket", "drugstore", "chemist", "department_store", "mall"}
    | SHOP_VALUES["food_shop"] | SHOP_VALUES["crafts"] | SHOP_VALUES["shop"]
)
# The tags an errand keeps: what it is, its name, what a request's conditions and the fixed line read, and what the
# introduction of the place and the words on arriving tell (F-4, F-28, F-32). `payment:*` is every tag so begun.
ERRAND_TAGS = {
    "name", "name:ja", "name:en", "amenity", "shop", "railway", "public_transport", "brand",
    "cuisine", "opening_hours", "wheelchair", "outdoor_seating", "takeaway", "smoking",
    "toilets", "toilets:wheelchair", "website", "description", "start_date", "operator",
}
ERRAND_TAG_PREFIXES = ("payment:",)


def errand_tag(key: str) -> bool:
    return key in ERRAND_TAGS or key.startswith(ERRAND_TAG_PREFIXES)


def is_errand(t: dict) -> bool:
    """Whether the element goes in the errands layer: a named place a request can be for, not a private one."""
    if "name" not in t or t.get("access") in ("private", "no"):
        return False
    return (
        t.get("amenity") in ERRAND_AMENITY
        or t.get("shop") in ERRAND_SHOP
        or t.get("railway") == "station"
        or t.get("public_transport") == "station"
    )


def _open(t: dict) -> bool:
    return t.get("access") not in ("private", "no")


# Each kind as kit-geo FacilityKind tells it (`matches`), and whether it is one the apps search for (`filters`).
FACILITIES: list[tuple[str, object, object]] = [
    ("TOILETS", lambda t: t.get("amenity") == "toilets", _open),
    ("DRINKING_WATER", lambda t: t.get("amenity") == "drinking_water", _open),
    ("VENDING_MACHINE", lambda t: t.get("amenity") == "vending_machine", lambda t: not VENDING_EXCLUDED.search(t.get("vending", ""))),
    ("SHELTER", lambda t: t.get("amenity") == "shelter", _open),
    ("BENCH", lambda t: t.get("amenity") == "bench", lambda t: True),
    ("BICYCLE_PARKING", lambda t: t.get("amenity") == "bicycle_parking", _open),
    ("CONVENIENCE_STORE", lambda t: t.get("shop") == "convenience", lambda t: True),
    ("BICYCLE_SHOP", lambda t: t.get("shop") == "bicycle", lambda t: True),
    (
        "BICYCLE_PUMP",
        lambda t: t.get("amenity") == "compressed_air" or (t.get("amenity") == "bicycle_repair_station" and t.get("service:bicycle:pump") == "yes"),
        lambda t: t.get("amenity") != "compressed_air" or _open(t),
    ),
    # What a traveler looks for (TabiGuide REQ-TABIGUIDE F-3): a staffed office, not a board or a map, and lockers.
    (
        "TOURIST_INFO",
        lambda t: t.get("tourism") == "information" and t.get("information") == "office",
        lambda t: "min_age" not in t and not ADULT_OFFICE.search(t.get("name", "")),
    ),
    ("LUGGAGE_LOCKER", lambda t: t.get("amenity") == "luggage_locker", _open),
]


def _road_named(t: dict, osm_type: str, ending: str) -> bool:
    """A road way whose name ends so: a slope or a bridge (kit-geo searches `way` only, by `name`)."""
    return osm_type == "way" and "highway" in t and t.get("name", "").endswith(ending)


def classify(t: dict, osm_type: str = "node") -> tuple[str, str | None] | None:
    """('facility', kind), ('spot', None) or ('shop', kind); None when the element goes in no tile."""
    for kind, matches, searched in FACILITIES:
        if matches(t):
            # An amenity is never a spot or a shop, searched or not.
            return ("facility", kind) if searched(t) else None
    if "name" not in t:
        return None
    if (
        "historic" in t
        or t.get("tourism") in SPOT_TOURISM
        or t.get("amenity") == "place_of_worship"
        or t.get("leisure") in SPOT_LEISURE
        or t.get("natural") in SPOT_NATURAL
        # REQ-NEARBY-TALK F-4: stations, bridges, slopes, libraries and theatres.
        or t.get("railway") == "station"
        or t.get("man_made") == "bridge"
        or (_road_named(t, osm_type, "橋") and t.get("bridge", "no") != "no")
        or _road_named(t, osm_type, "坂")
        or t.get("amenity") in ("library", "theatre")
    ):
        return ("spot", None)
    if "brand" in t or "brand:wikidata" in t:
        return None
    amenity = t.get("amenity")
    if amenity == "restaurant":
        return ("shop", "restaurant")
    if amenity in ("cafe", "ice_cream"):
        return ("shop", "cafe")
    if amenity == "marketplace":
        return ("shop", "market")
    for kind, values in SHOP_VALUES.items():
        if t.get("shop") in values:
            return ("shop", kind)
    return None


# ---- geohash ----


def encode(lat: float, lon: float, precision: int = PRECISION) -> str:
    lat_lo, lat_hi, lon_lo, lon_hi = -90.0, 90.0, -180.0, 180.0
    out, bits, ch, even = [], 0, 0, True
    while len(out) < precision:
        if even:
            mid = (lon_lo + lon_hi) / 2
            if lon >= mid:
                ch, lon_lo = ch * 2 + 1, mid
            else:
                ch, lon_hi = ch * 2, mid
        else:
            mid = (lat_lo + lat_hi) / 2
            if lat >= mid:
                ch, lat_lo = ch * 2 + 1, mid
            else:
                ch, lat_hi = ch * 2, mid
        even = not even
        bits += 1
        if bits == 5:
            out.append(BASE32[ch])
            bits, ch = 0, 0
    return "".join(out)


def read_poly(path: Path) -> MultiPolygon:
    """An Osmosis polygon file (Geofabrik's `.poly`): rings of `lon lat`, holes marked with `!`."""
    outers, holes, ring, name = [], [], None, None
    lines = [l.strip() for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    for line in lines[1:]:
        if ring is None:
            if line == "END":
                break
            name, ring = line, []
        elif line == "END":
            (holes if name.startswith("!") else outers).append(Polygon(ring))
            ring = None
        else:
            lon, lat = map(float, line.split()[:2])
            ring.append((lon, lat))
    shape = shapely.union_all(outers)
    for h in holes:
        shape = shape.difference(h)
    return shape if isinstance(shape, MultiPolygon) else MultiPolygon([shape])


def covering(area: MultiPolygon) -> set[str]:
    """The geohashes of 5 characters whose cells the area reaches."""
    min_lon, min_lat, max_lon, max_lat = area.bounds
    inside = prep(area)
    found = set()
    i0, i1 = math.floor((min_lon + 180) / CELL_LON), math.floor((max_lon + 180) / CELL_LON)
    j0, j1 = math.floor((min_lat + 90) / CELL_LAT), math.floor((max_lat + 90) / CELL_LAT)
    for i in range(i0, i1 + 1):
        lon = -180 + i * CELL_LON
        for j in range(j0, j1 + 1):
            lat = -90 + j * CELL_LAT
            if inside.intersects(box(lon, lat, lon + CELL_LON, lat + CELL_LAT)):
                found.add(encode(lat + CELL_LAT / 2, lon + CELL_LON / 2))
    return found


# ---- shapes ----


def simplify(coords: list[tuple[float, float]]) -> list[float]:
    """A line of (lat, lon), cut to 5m (Douglas-Peucker) and rounded, as `[lat, lon, ...]`."""
    if len(coords) > 2:
        k = math.cos(math.radians(coords[0][0])) * M_PER_DEG
        line = LineString([(lon * k, lat * M_PER_DEG) for lat, lon in coords]).simplify(SIMPLIFY_M, preserve_topology=False)
        coords = [(y / M_PER_DEG, x / k) for x, y in line.coords]
    return [v for lat, lon in coords for v in (round(lat, 5), round(lon, 5))]


def center(points: list[tuple[float, float]]) -> tuple[float, float]:
    """The centre of the box around the points, as Overpass's `center`."""
    lats = [p[0] for p in points]
    lons = [p[1] for p in points]
    return (min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2


# ---- reading ----


@dataclass
class Wanted:
    type: str
    id: int
    tags: dict
    # ('facility', kind), ('spot', None) or ('shop', kind) as `classify` tells; ('errand', None) for an element that
    # goes in the errands layer only.
    what: tuple[str, str | None]
    lat: float = 0.0
    lon: float = 0.0
    lines: list[list[tuple[float, float]]] = field(default_factory=list)
    closed: bool = False
    member_ways: list[int] = field(default_factory=list)
    member_nodes: list[int] = field(default_factory=list)
    errand: bool = False
    # A board's last edit's date (`YYYY-MM-DD`), its text's 取った日 (REQ-SPOT-REFERENCES F-28); "" when the data has none.
    edited: str = ""


ERRAND_ONLY = ("errand", None)
# An information board with a text, for the `refs` layer only (REQ-SPOT-REFERENCES F-28).
BOARD = ("board", None)


def tags_of(o) -> dict:
    return {t.k: t.v for t in o.tags}


def edited(o) -> str:
    """The element's last edit's date, or "" when the extract has no times."""
    try:
        ts = o.timestamp
    except Exception:  # noqa: BLE001 - an extract without metadata
        return ""
    return ts.strftime("%Y-%m-%d") if ts is not None and ts.year > 1970 else ""


def read(pbf: Path) -> tuple[list[Wanted], list[tuple[float, float]]]:
    """The elements that go in tiles, with positions and outlines, and the traffic signals."""
    relations: list[Wanted] = []
    member_ways: dict[int, list[tuple[float, float]]] = {}
    member_nodes: dict[int, tuple[float, float]] = {}
    for r in osmium.FileProcessor(str(pbf), osmium.osm.RELATION):
        t = tags_of(r)
        what, errand = classify(t, "relation"), is_errand(t)
        if what is None and not errand:
            continue
        w = Wanted("relation", r.id, t, what or ERRAND_ONLY, errand=errand)
        w.member_ways = [m.ref for m in r.members if m.type == "w"]
        w.member_nodes = [m.ref for m in r.members if m.type == "n"]
        for ref in w.member_ways:
            member_ways[ref] = []
        for ref in w.member_nodes:
            member_nodes[ref] = None
        relations.append(w)

    found: list[Wanted] = []
    signals: list[tuple[float, float]] = []
    for o in osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY).with_locations():
        if o.is_node():
            if not o.location.valid():
                continue
            here = (o.location.lat, o.location.lon)
            if o.id in member_nodes:
                member_nodes[o.id] = here
            if len(o.tags) == 0:
                continue
            t = tags_of(o)
            if t.get("highway") == "traffic_signals":
                signals.append(here)
                continue
            what, errand = classify(t), is_errand(t)
            if what is not None or errand:
                found.append(Wanted("node", o.id, t, what or ERRAND_ONLY, *here, errand=errand))
            elif bd.is_board(t):
                found.append(Wanted("node", o.id, t, BOARD, *here, edited=edited(o)))
        else:
            try:
                coords = [(n.location.lat, n.location.lon) for n in o.nodes]
            except osmium.InvalidLocationError:
                continue
            if not coords:
                continue
            if o.id in member_ways:
                member_ways[o.id] = coords
            t = tags_of(o)
            what, errand = classify(t, "way"), is_errand(t)
            if what is not None or errand:
                w = Wanted("way", o.id, t, what or ERRAND_ONLY, *center(coords), errand=errand)
                w.lines = [coords]
                w.closed = len(o.nodes) > 2 and o.nodes[0].ref == o.nodes[-1].ref
                found.append(w)
            elif bd.is_board(t):
                found.append(Wanted("way", o.id, t, BOARD, *center(coords), edited=edited(o)))

    for w in relations:
        w.lines = [member_ways[ref] for ref in w.member_ways if member_ways.get(ref)]
        points = [p for line in w.lines for p in line] + [member_nodes[ref] for ref in w.member_nodes if member_nodes.get(ref)]
        if not points:
            continue
        w.lat, w.lon = center(points)
        found.append(w)
    return found, signals


# ---- writing ----


def scan_ids(pbf: Path) -> set[str]:
    """The Wikidata items of the spots and the errands (REQ-WIKIDATA F-31), read without positions (quick, so they can be
    fetched while `read` runs)."""
    ids: set[str] = set()
    kinds = {osmium.osm.NODE: "node", osmium.osm.WAY: "way", osmium.osm.RELATION: "relation"}
    for o in osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY | osmium.osm.RELATION):
        if len(o.tags) == 0 or "wikidata" not in o.tags:
            continue
        t = tags_of(o)
        osm_type = "node" if o.is_node() else "way" if o.is_way() else "relation"
        if (classify(t, osm_type) == ("spot", None) or is_errand(t)) and (i := wd.wikidata_id(t)):
            ids.add(i)
    return ids


def extent(w: Wanted) -> tuple[float, float, float, float]:
    """South, west, north, east of the spot's outline, or its point."""
    points = [p for line in w.lines for p in line] or [(w.lat, w.lon)]
    return min(p[0] for p in points), min(p[1] for p in points), max(p[0] for p in points), max(p[1] for p in points)


def element(w: Wanted, state: wd.State | None = None) -> dict:
    out = {"id": f"{w.type}/{w.id}", "lat": round(w.lat, 5), "lon": round(w.lon, 5)}
    kind = w.what[0]
    if kind == "facility":
        out["kind"] = w.what[1]
        name = w.tags.get("name:ja") or w.tags.get("name")
        if name:
            out["name"] = name
        if w.what[1] == "SHELTER" and w.tags.get("shelter_type") == "public_transport":
            out["publicTransport"] = True
        return out
    out["tags"] = dict(sorted(w.tags.items()))
    if kind == "spot" and w.type != "node":
        lines = [l for l in (simplify(line) for line in w.lines) if len(l) >= 4]
        if lines:
            if w.type == "way":
                area = w.closed and w.tags.get("area") != "no"
            else:
                area = w.tags.get("type") in ("multipolygon", "boundary") and w.tags.get("area") != "no"
            out["shape"] = {"area": area, "lines": lines}
    if kind == "spot" and state is not None and (i := wd.wikidata_id(w.tags)):
        if values := wd.values(state.items.get(i), state.labels, extent(w)):
            out["wikidata"] = values
    return out


def errand_element(w: Wanted, state: wd.State | None = None) -> dict:
    """An element of the errands layer: where it is, the tags a request reads (F-4), and its Wikidata values as a
    spot's (REQ-WIKIDATA F-31)."""
    tags = {k: v for k, v in sorted(w.tags.items()) if errand_tag(k)}
    out = {"id": f"{w.type}/{w.id}", "lat": round(w.lat, 5), "lon": round(w.lon, 5), "tags": tags}
    if state is not None and (i := wd.wikidata_id(w.tags)):
        if values := wd.values(state.items.get(i), state.labels, extent(w)):
            out["wikidata"] = values
    return out


def order(e: dict) -> tuple[int, int]:
    kind, _, number = e["id"].partition("/")
    return ({"node": 0, "way": 1, "relation": 2}[kind], int(number))


def timed(step: str, fn: Callable):
    """[fn]'s result, with how long it took logged as `{"event": "timing", ...}`, so the operator sees where the batch spends its time."""
    start = time.monotonic()
    try:
        return fn()
    finally:
        print(json.dumps({"event": "timing", "step": step, "seconds": round(time.monotonic() - start)}), flush=True)


def make(
    pbf: Path, poly: Path, out: Path, timestamp: str,
    wikidata: "Callable[[set[str]], tuple[wd.State, wd.Report]] | None" = None,
    events: "Callable[[], ev.Collected] | None" = None,
    places: "Callable[[], tuple[dict[str, list[dict]], dict]] | None" = None,
    wikipedia: "Callable[[dict[str, bool]], tuple[wp.State, wp.Report]] | None" = None,
    municipal: "mu.Collect | None" = None,
    geosearch: "Callable[[list[gs.Spot]], tuple[dict[str, str], gs.State, gs.Report]] | None" = None,
) -> dict:
    """The tiles; [wikidata] brings the items of the spots' ids up to date (REQ-WIKIDATA F-7b: while `read` runs),
    [events] collects the local events (REQ-LOCAL-EVENTS F-6a: while `read` runs too), [places] gives
    each tile's towns' readings and their report, and [wikipedia] brings the articles of the spots and the
    towns, rivers and roads up to date for the `refs` layer (API-SPOT-TILES ST-15, after the Wikidata items:
    they name the articles), and [municipal] collects the municipalities' 観光施設一覧, 文化財一覧 and 公園一覧 for it too
    (REQ-SPOT-REFERENCES F-6〜F-10), and [geosearch] finds by place the articles of the spots without one (F-26)."""
    state, report = None, None
    collected, failure = None, None
    readings, readings_report = {}, None
    areas: list[rf.Area] = []
    lists, lists_failure = None, None
    with ThreadPoolExecutor(5) as pool:
        ids = (lambda: scan_ids(pbf) | rf.area_wikidata_ids(pbf)) if wikipedia else (lambda: scan_ids(pbf))
        fetching = pool.submit(lambda: (lambda found_ids: timed("wikidata", lambda: wikidata(found_ids)))(timed("wikidata_ids", ids))) if wikidata else None
        collecting = pool.submit(timed, "events", events) if events else None
        naming = pool.submit(timed, "places", places) if places else None
        reading_areas = pool.submit(timed, "areas", lambda: rf.read_areas(pbf)) if wikipedia else None
        listing = pool.submit(timed, "municipal", municipal) if wikipedia and municipal else None
        found, signals = timed("read", lambda: read(pbf))
        if naming:
            readings, readings_report = naming.result()
        if fetching:
            state, report = fetching.result()
        if reading_areas:
            areas = reading_areas.result()
        if listing:
            try:
                lists = listing.result()
            except Exception as e:  # noqa: BLE001 - the refs go on with the articles only
                lists_failure = f"{type(e).__name__}: {e}"
        if collecting:
            try:
                collected = collecting.result()
            except Exception as e:  # noqa: BLE001 - the spot tiles go on without the events (F-6b)
                failure = f"{type(e).__name__}: {e}"
    tiles: dict[str, dict[str, list]] = defaultdict(lambda: {"spots": [], "facilities": [], "shops": [], "signals": [], "errands": []})
    with_wikidata = 0
    spot_titles: list[tuple[str, float, float, str]] = []
    untitled: list[gs.Spot] = []
    named_spots: list[mu.Spot] = []
    boards: list[bd.Board] = []
    spot_points: list[tuple[str, float, float]] = []
    errands_with_wikidata = 0
    for w in found:
        if w.what == BOARD:
            boards.append(bd.Board(f"{w.type}/{w.id}", w.lat, w.lon, w.tags, w.edited))
            continue
        if w.errand:
            e = errand_element(w, state)
            errands_with_wikidata += "wikidata" in e
            tiles[encode(w.lat, w.lon)]["errands"].append(e)
        if w.what == ERRAND_ONLY:
            continue
        bucket = {"facility": "facilities", "spot": "spots", "shop": "shops"}[w.what[0]]
        e = element(w, state)
        with_wikidata += "wikidata" in e
        tiles[encode(w.lat, w.lon)][bucket].append(e)
        if w.what[0] == "spot":
            spot_points.append((e["id"], w.lat, w.lon))
        if w.what[0] == "spot" and (title := rf.spot_title(w.tags, e.get("wikidata"))):
            spot_titles.append((e["id"], w.lat, w.lon, title))
        elif geosearch and w.what[0] == "spot" and "name" in w.tags:
            untitled.append((e["id"], w.lat, w.lon, w.tags, extent(w)))
        if lists is not None and w.what[0] == "spot" and (keys := mu.spot_keys(w.tags)):
            named_spots.append((e["id"], w.lat, w.lon, keys))
    for lat, lon in sorted(signals):
        tiles[encode(lat, lon)]["signals"].append((round(lat, 5), round(lon, 5)))

    written = time.monotonic()
    hashes = covering(read_poly(poly)) | set(tiles)
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest = {"osmTimestamp": timestamp, "generatedAt": generated, "tiles": {}, "counts": defaultdict(int)}
    if report is not None:
        manifest["wikidata"] = {**report.as_dict(), "spots": with_wikidata, "errands": errands_with_wikidata}
    if readings_report is not None:
        manifest["places"] = readings_report
    for h in sorted(hashes):
        t = tiles.get(h, {"spots": [], "facilities": [], "shops": [], "signals": [], "errands": []})
        layers = {
            "base": {
                "spots": sorted(t["spots"], key=order),
                "facilities": sorted(t["facilities"], key=order),
                "signals": [v for p in t["signals"] for v in p],
                **({"places": readings[h]} if h in readings else {}),
            },
            "shops": {"shops": sorted(t["shops"], key=order)},
            "errands": {"errands": sorted(t["errands"], key=order)},
        }
        for layer, body in layers.items():
            content = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
            tile = {
                "format": FORMAT, "version": VERSION, "layer": layer, "tile": h,
                "osmTimestamp": timestamp, "generatedAt": generated, "license": LICENSE, "attribution": ATTRIBUTION,
                **body,
            }
            path = out / "v1" / layer / f"{h}.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(tile, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            # Unchanged tiles aren't uploaded again, so their ETag stays (ST-5): hash without the times.
            manifest["tiles"][f"{layer}/{h}"] = hashlib.sha256(f"{layer}/{h}:{content}".encode()).hexdigest()
        for key in ("spots", "facilities", "shops", "errands"):
            manifest["counts"][key] += len(t[key])
        manifest["counts"]["signals"] += len(t["signals"])
    print(json.dumps({"event": "timing", "step": "write_base", "seconds": round(time.monotonic() - written)}), flush=True)
    if events:
        timed("write_events", lambda: write_events(out, found, collected, failure, timestamp, generated, manifest))
    found_lists = (lists, lists_failure, named_spots)
    found_boards = (boards, spot_points, timestamp[:10])
    kept_by_place: list[gs.State] = []
    found_by_place = (untitled, geosearch, kept_by_place)
    articles = write_refs(out, spot_titles, areas, state, wikipedia, generated, manifest, found_lists, found_boards, found_by_place) if wikipedia else None
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    if state is not None:
        manifest["_state"] = state
    if articles is not None:
        manifest["_refsState"] = articles
    if kept_by_place:
        manifest["_geosearchState"] = kept_by_place[0]
    if lists is not None and "refsTiles" in manifest:
        manifest["_municipalState"] = lists.state
    if collected is not None and "eventTiles" in manifest:
        manifest["_eventsState"] = collected.state
    return manifest


def write_refs(
    out: Path, spot_titles: list[tuple[str, float, float, str]], areas: list[rf.Area], state: "wd.State | None",
    wikipedia: "Callable[[dict[str, bool]], tuple[wp.State, wp.Report]]", generated: str, manifest: dict,
    lists: "tuple[mu.Collected | None, str | None, list[mu.Spot]]" = (None, None, []),
    boards: "tuple[list[bd.Board], list[tuple[str, float, float]], str]" = ([], [], ""),
    by_place: "tuple[list[gs.Spot], Callable | None, list[gs.State]]" = ([], None, []),
) -> "wp.State | None":
    """The `refs` layer (API-SPOT-TILES ST-15) and what the operator is told; on a failure, only that (last week's layer stays).
    The articles to keep for next week, unless they are last week's (F-5). [lists] are the municipalities' rows, why they
    couldn't be had, and the spots to tie them to (REQ-SPOT-REFERENCES F-8). [boards] are the information boards, the
    spots' positions and the data's date, for the boards' texts (F-28). [by_place] are the spots without an article and
    what finds theirs by place (F-26), and where to put what it keeps for next week."""
    collected, lists_failure, named_spots = lists
    board_list, spot_points, data_date = boards
    untitled, geosearch, kept_by_place = by_place
    place_report = None
    if geosearch is not None:
        try:
            found, kept, place_report = timed("geosearch", lambda: geosearch(untitled))
            where = {sid: (lat, lon) for sid, lat, lon, *_ in untitled}
            spot_titles = spot_titles + [(sid, *where[sid], t) for sid, t in found.items()]
            kept_by_place.append(kept)
        except Exception as e:  # noqa: BLE001 - the refs go on with the articles F-1 names
            place_report = {"failed": f"{type(e).__name__}: {e}"}
    try:
        area_titles = [(a, t) for a in areas if (t := rf.area_title(a, state))]
        titles = {t: True for _, t in area_titles} | {t: False for *_, t in spot_titles}
        articles, report = timed("wikipedia", lambda: wikipedia(titles))
        municipal = {}
        if collected is not None:
            where = {sid: (lat, lon) for sid, lat, lon, _ in named_spots}
            municipal = {sid: (*where[sid], es) for sid, es in mu.match(collected, named_spots).items()}
        by_board, board_report = bd.attach(board_list, spot_points, data_date)
        points = {sid: (lat, lon) for sid, lat, lon in spot_points}
        for sid, es in by_board.items():
            municipal.setdefault(sid, (*points[sid], []))[2].extend(es)
        layer, built = timed("refs_layer", lambda: rf.layer(spot_titles, area_titles, articles, encode, municipal))
        manifest["refsTiles"] = timed("write_refs", lambda: rf.write(out, layer, generated, built))
    except Exception as e:  # noqa: BLE001 - the spot tiles go on without the refs
        manifest["refs"] = {"failed": f"{type(e).__name__}: {e}"}
        return None
    lists_report = collected.report.as_dict() if collected is not None else {"failed": lists_failure} if lists_failure else None
    places = place_report.as_dict() if isinstance(place_report, gs.Report) else place_report
    manifest["refs"] = {
        "wikipedia": report.as_dict(), **({"municipal": lists_report} if lists_report else {}), "boards": board_report.as_dict(),
        **({"geosearch": places} if places else {}), **built.as_dict(),
    }
    return None if report.stale else articles


def venues(found: list[Wanted]) -> dict[str, list[tuple[float, float]]]:
    """The spots' and facilities' names (as `events.venue_key`) and positions, for the venues (REQ-LOCAL-EVENTS F-14)."""
    out: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for w in found:
        if w.what[0] in ("spot", "facility"):
            for name in {w.tags.get("name"), w.tags.get("name:ja")} - {None}:
                if key := ev.venue_key(name):
                    out[key].append((w.lat, w.lon))
    return out


def write_events(out: Path, found: list[Wanted], collected: "ev.Collected | None", failure: str | None, timestamp: str, generated: str, manifest: dict) -> None:
    """The events layer (API-SPOT-TILES ST-11) and what the operator is told; on a failure, only that (F-6b)."""
    if collected is None:
        manifest["events"] = {"failed": failure or "not collected"}
        return
    try:
        located = ev.locate(collected, venues(found))
        tiles = ev.layer(located, encode)
    except Exception as e:  # noqa: BLE001
        manifest["events"] = {"failed": f"{type(e).__name__}: {e}", **collected.report.as_dict()}
        return
    since, until = ev.window(collected.today)
    manifest["eventTiles"] = {}
    for h, items in sorted(tiles.items()):
        body = {"eventsFrom": since, "eventsUntil": until, "events": items}
        tile = {
            "format": FORMAT, "version": VERSION, "layer": "events", "tile": h,
            "osmTimestamp": timestamp, "generatedAt": generated, "license": LICENSE, "attribution": ATTRIBUTION,
            **body,
        }
        path = out / "v1" / "events" / f"{h}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(tile, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        content = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        manifest["eventTiles"][f"events/{h}"] = hashlib.sha256(f"events/{h}:{content}".encode()).hexdigest()
    used = {e.dataset.url: e.dataset for e in located}
    manifest["events"] = {
        "events": len(located),
        "tiles": len(tiles),
        "sources": [
            {"title": d.title, "publisher": d.publisher, "page": d.page, "license": d.license}
            for d in sorted(used.values(), key=lambda d: d.page)
        ],
        "isjFiles": sorted(set(collected.isj_files)),
        **collected.report.as_dict(),
    }


def main(argv: list[str]) -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("pbf", type=Path)
    p.add_argument("poly", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--timestamp", default=None, help="the time of the OpenStreetMap data (the extract's replication timestamp)")
    p.add_argument("--wikidata-state", default=None, help="where the fetched Wikidata items are kept: a file or s3://<bucket>/<key>")
    p.add_argument("--events-state", default=None, help="where the fetched event lists are kept: a file or s3://<bucket>/<key>")
    p.add_argument("--events-config", type=Path, default=Path(__file__).with_name("events_config.json"))
    p.add_argument("--isj-cache", default=None, help="where the 位置参照情報 zips are kept: a folder or s3://<bucket>/<prefix>")
    p.add_argument("--wikipedia-state", default=None, help="where the fetched Wikipedia articles are kept: a file or s3://<bucket>/<key>")
    p.add_argument("--municipal-state", default=None, help="where the fetched 観光施設一覧, 文化財一覧 and 公園一覧 are kept (with --wikipedia-state): a file or s3://<bucket>/<key>")
    p.add_argument("--geosearch-state", default=None, help="where the articles found by place are kept (with --wikipedia-state): a file or s3://<bucket>/<key>")
    p.add_argument("--places-state", default=None, help="where last week's towns' readings and the postal code data are kept: a folder or s3://<bucket>/<prefix>")
    p.add_argument(
        "--prefectures", type=int, nargs="*", default=None,
        help="only these prefectures' event lists, municipalities' lists and towns' readings (development's, with its region's extract); all when left out",
    )
    a = p.parse_args(argv)
    only = set(a.prefectures) if a.prefectures else None
    ts = a.timestamp or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    fetch = None
    if a.wikidata_state:
        old = wd.State.from_json(load(a.wikidata_state))
        fetch = lambda ids: wd.Fetcher().refresh(ids, old)  # noqa: E731
    collect = None
    if a.events_state:
        config = json.loads(a.events_config.read_text(encoding="utf-8"))
        cache = (a.isj_cache or str(a.out.parent / "isj")).rstrip("/")
        http = ev.Http()
        store = ev.IsjStore(config["isj"], lambda k: load(f"{cache}/{k}"), lambda k, b: save(f"{cache}/{k}", b, "application/zip"), http.get)
        collect = lambda: ev.collect(config, ev.State.from_json(load(a.events_state)), http.get, store, prefectures=only)  # noqa: E731
    name = None
    if a.places_state:
        versions = json.loads(a.events_config.read_text(encoding="utf-8"))["isj"]
        name = lambda: towns(a.places_state, a.isj_cache or str(a.out.parent / "isj"), versions, prefectures=only)  # noqa: E731
    articles = None
    if a.wikipedia_state:
        kept = wp.State.from_json(load(a.wikipedia_state))
        articles = lambda titles: wp.Fetcher().refresh(titles, kept)  # noqa: E731
    lists = None
    if a.wikipedia_state and a.municipal_state:
        config = json.loads(a.events_config.read_text(encoding="utf-8"))
        lists = lambda: mu.collect(config, mu.State.from_json(load(a.municipal_state)), ev.Http().get, prefectures=only)  # noqa: E731
    by_place = None
    if a.wikipedia_state and a.geosearch_state:
        known = gs.State.from_json(load(a.geosearch_state))
        by_place = lambda spots: gs.Finder().find(spots, known)  # noqa: E731
    m = make(a.pbf, a.poly, a.out, ts, fetch, collect, name, articles, lists, by_place)
    if a.geosearch_state and "_geosearchState" in m:
        save(a.geosearch_state, m.pop("_geosearchState").to_json())
    m.pop("_geosearchState", None)
    if a.municipal_state and "_municipalState" in m:
        save(a.municipal_state, m.pop("_municipalState").to_json())
    m.pop("_municipalState", None)
    if a.wikipedia_state and "_refsState" in m:
        save(a.wikipedia_state, m.pop("_refsState").to_json())
    m.pop("_refsState", None)
    if a.events_state and "_eventsState" in m:
        save(a.events_state, m.pop("_eventsState").to_json())
    m.pop("_eventsState", None)
    if a.wikidata_state and not m["wikidata"]["stale"]:
        # A stale week (F-8) left the old items as they were; nothing new to keep.
        save(a.wikidata_state, m.pop("_state").to_json())
    m.pop("_state", None)
    events = {k: m["events"][k] for k in ("events", "tiles", "failed") if k in m.get("events", {})}
    named = {k: v for k, v in m.get("places", {}).items() if k != "isjFiles"}
    refs = {k: m["refs"][k] for k in ("spots", "areas", "tiles", "bytes", "failed") if k in m.get("refs", {})}
    print(json.dumps({"tiles": len(m["tiles"]), **m["counts"], **({"wikidata": m["wikidata"]} if "wikidata" in m else {}), **({"events": events} if events else {}), **({"places": named} if named else {}), **({"refs": refs} if refs else {})}, ensure_ascii=False), flush=True)


def towns(
    state: str, isj_cache: str, versions: dict[str, str], get: "Callable | None" = None, prefectures: "set[int] | None" = None,
) -> tuple[dict[str, list[dict]], dict]:
    """This week's `places`, kept in [state] for next week; last week's when they can't be made (with why)."""
    import gzip

    folder, cache = state.rstrip("/"), isj_cache.rstrip("/")
    get = get or ev.Http().get
    store = ev.IsjStore(versions, lambda k: load(f"{cache}/{k}"), lambda k, b: save(f"{cache}/{k}", b, "application/zip"), get)
    try:
        tiles, report = pl.collect(
            store, get, lambda: load(f"{folder}/utf_ken_all.zip"), lambda b: save(f"{folder}/utf_ken_all.zip", b, "application/zip"), encode,
            sorted(prefectures) if prefectures else range(1, 48),
        )
    except Exception as e:  # noqa: BLE001 - the tiles go on with last week's readings
        why = f"{type(e).__name__}: {e}"
        old = load(f"{folder}/places.json.gz")
        if old is None:
            return {}, {"failed": why}
        kept = json.loads(gzip.decompress(old))
        return kept["tiles"], {**kept["report"], "failed": why, "kept": True}
    body = json.dumps({"tiles": tiles, "report": report}, ensure_ascii=False).encode()
    save(f"{folder}/places.json.gz", gzip.compress(body, mtime=0))
    return tiles, report


def load(where: str) -> bytes | None:
    if where.startswith("s3://"):
        import boto3
        from botocore.exceptions import ClientError

        bucket, _, key = where[5:].partition("/")
        try:
            return boto3.client("s3").get_object(Bucket=bucket, Key=key)["Body"].read()
        except ClientError as e:
            if e.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None
            raise
    path = Path(where)
    return path.read_bytes() if path.is_file() else None


def save(where: str, data: bytes, content_type: str = "application/gzip") -> None:
    if where.startswith("s3://"):
        import boto3

        bucket, _, key = where[5:].partition("/")
        boto3.client("s3").put_object(Bucket=bucket, Key=key, Body=data, ContentType=content_type)
        return
    Path(where).parent.mkdir(parents=True, exist_ok=True)
    Path(where).write_bytes(data)


if __name__ == "__main__":
    main(sys.argv[1:])
