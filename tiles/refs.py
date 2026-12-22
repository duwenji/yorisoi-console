"""The `refs` layer (platform API-SPOT-TILES ST-15・ST-16「参考の文章の層」): the spots' and the towns', rivers' and
roads' Wikipedia text, by tile.

The towns, rivers and roads (`areas`, platform REQ-RICH-TALK F-5〜F-8) are read from the same extract as the
spots: a `place` node of a town or smaller, a river or canal, a historic road or a road named 〜街道, with a
Japanese Wikipedia article (its `wikipedia` tag, or the article of its `wikidata` item). A town goes in the tiles
within 1 km of it, a river or road in every tile its lines pass through. A river's line without an article takes the
article of its water of the same name within 1 km (platform REQ-AREA-MATERIALS D-8): OSM often tags the article on the
water's surface only.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable


import places as pl
import wikidata as wd
import wikipedia as wp

FORMAT = "yorisoi-spot-refs"
VERSION = 1
LICENSE = "CC-BY-SA-4.0"
ATTRIBUTION = "Wikipedia の記事（CC BY-SA 4.0）・各自治体のオープンデータ（CC BY 4.0）・OpenStreetMap の説明板の文（ODbL 1.0）をもとに、整えて切ったもの"
NOTICES = {
    "CC-BY-SA-4.0": "Wikipedia の記事をもとに改変（CC BY-SA 4.0）",
    "CC-BY-4.0": "各自治体のオープンデータをもとに改変（CC BY 4.0）",
    "CC-BY-2.1-JP": "各自治体のオープンデータをもとに改変（CC BY 2.1 JP）",
    "CC-BY": "各自治体のオープンデータをもとに改変（CC BY）",
    "CC0-1.0": "各自治体のオープンデータをもとに改変（CC0 1.0）",
    "PDL-1.0": "各自治体のオープンデータをもとに改変（公共データ利用規約 第1.0版）",
    "ODbL-1.0": "OpenStreetMap の説明板の文をもとに改変（ODbL 1.0、© OpenStreetMap contributors）",
}
SPOT_PARTS = ("summary", "history", "legend")
AREA_PARTS = ("summary", "history")
TOWNS = frozenset({"suburb", "quarter", "neighbourhood", "village", "hamlet"})
STEP_M = 500.0
# A river's or road's `points` (platform API-SPOT-TILES, REQ-RICH-TALK F-7): its line thinned to about this, and in a tile
# those within POINT_MARGIN_M of it, so the app can tell whether one is near (F-15's 300 m).
POINT_STEP_M = 200.0
POINT_MARGIN_M = 300.0
# How far a river's water may be from its line for the line to take the water's article (REQ-AREA-MATERIALS D-8).
DONOR_M = 1_000.0
ARTICLE_TAGS = ("wikipedia", "wikidata")


def jawiki_tag(tags: dict) -> str | None:
    """The article of an OSM `wikipedia` tag, when it is the Japanese Wikipedia's."""
    v = tags.get("wikipedia", "").strip()
    return v[3:].strip() or None if v.startswith("ja:") else None


def area_kind(tags: dict, osm_type: str) -> str | None:
    """`town`, `river` or `road` for an element that can be an area (F-5), else None. Boundaries aren't (F-8)."""
    if not (tags.get("name:ja") or tags.get("name")) or tags.get("boundary") or tags.get("admin_level"):
        return None
    if osm_type == "node" and tags.get("place") in TOWNS:
        return "town"
    if osm_type != "node" and tags.get("waterway") in ("river", "canal"):
        return "river"
    if osm_type != "node" and (tags.get("historic") == "road" or (tags.get("highway") and (tags.get("name") or "").endswith("街道"))):
        return "road"
    return None


@dataclass
class Area:
    type: str
    id: int
    kind: str
    name: str
    tags: dict
    lines: list[list[tuple[float, float]]] = field(default_factory=list)
    member_ways: list[int] = field(default_factory=list)

    @property
    def key(self) -> str:
        return f"{self.type}/{self.id}"


def wanted(tags: dict, osm_type: str) -> str | None:
    """The area's kind when it has an article to look up."""
    kind = area_kind(tags, osm_type)
    return kind if kind and (jawiki_tag(tags) or wd.wikidata_id(tags)) else None


def is_donor(tags: dict, osm_type: str) -> bool:
    """A river's water with an article, which a line of the same name may take (REQ-AREA-MATERIALS D-8)."""
    if osm_type == "node" or not (tags.get("name:ja") or tags.get("name")) or not (jawiki_tag(tags) or wd.wikidata_id(tags)):
        return False
    return (tags.get("natural") == "water" and tags.get("water") in ("river", "canal")) or (osm_type == "relation" and tags.get("type") == "waterway")


def is_bare_line(tags: dict, osm_type: str) -> bool:
    """A river's line that has no article of its own."""
    return osm_type == "way" and area_kind(tags, osm_type) == "river" and not (jawiki_tag(tags) or wd.wikidata_id(tags))


def donor_names(pbf: Path) -> set[str]:
    """The names of the waters a line may take an article from, read without positions."""
    import osmium  # here, so the relay's function (on_request.py) uses this module without it
    names: set[str] = set()
    for o in osmium.FileProcessor(str(pbf), osmium.osm.WAY | osmium.osm.RELATION):
        if len(o.tags) == 0:
            continue
        t = {x.k: x.v for x in o.tags}
        if is_donor(t, "way" if o.is_way() else "relation"):
            names.add(t.get("name:ja") or t["name"])
    return names


def _near(a: list[list[tuple[float, float]]], b: list[list[tuple[float, float]]], within_m: float) -> bool:
    """Whether a point of [a] is within [within_m] of a point of [b], on a plane (good to a few metres at this range)."""
    pa = [p for line in a for p in line]
    pb = [p for line in b for p in line]
    if not pa or not pb:
        return False
    margin = within_m / 111_000.0 * 1.5
    if min(p[0] for p in pa) > max(p[0] for p in pb) + margin or max(p[0] for p in pa) < min(p[0] for p in pb) - margin:
        return False
    if min(p[1] for p in pa) > max(p[1] for p in pb) + margin or max(p[1] for p in pa) < min(p[1] for p in pb) - margin:
        return False
    step_a = max(1, len(pa) // 200)
    step_b = max(1, len(pb) // 200)
    for la, lo in pa[::step_a]:
        k = math.cos(math.radians(la)) * 111_320.0
        for lb, lob in pb[::step_b]:
            if math.hypot((lob - lo) * k, (lb - la) * 110_540.0) <= within_m:
                return True
    return False


def read_areas(pbf: Path) -> list[Area]:
    """The towns, rivers and roads with an article, with their points and lines."""
    import osmium
    names = donor_names(pbf)
    relations: list[Area] = []
    donors: list[Area] = []
    members: dict[int, list[tuple[float, float]]] = {}
    for r in osmium.FileProcessor(str(pbf), osmium.osm.RELATION):
        t = {x.k: x.v for x in r.tags}
        kind = wanted(t, "relation")
        donor = is_donor(t, "relation")
        if kind is None and not donor:
            continue
        a = Area("relation", r.id, kind or "river", t.get("name:ja") or t["name"], t, member_ways=[m.ref for m in r.members if m.type == "w"])
        for ref in a.member_ways:
            members[ref] = []
        if kind is not None:
            relations.append(a)
        if donor:
            donors.append(a)
    found: list[Area] = []
    bare: list[Area] = []
    for o in osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY).with_locations():
        if o.is_node():
            if len(o.tags) == 0 or not o.location.valid():
                continue
            t = {x.k: x.v for x in o.tags}
            if (kind := wanted(t, "node")) is not None:
                found.append(Area("node", o.id, kind, t.get("name:ja") or t["name"], t, [[(o.location.lat, o.location.lon)]]))
            continue
        try:
            coords = [(n.location.lat, n.location.lon) for n in o.nodes]
        except osmium.InvalidLocationError:
            continue
        if o.id in members:
            members[o.id] = coords
        if len(o.tags) == 0:
            continue
        t = {x.k: x.v for x in o.tags}
        if coords and (kind := wanted(t, "way")) is not None:
            found.append(Area("way", o.id, kind, t.get("name:ja") or t["name"], t, [coords]))
        elif coords and is_bare_line(t, "way") and (t.get("name:ja") or t["name"]) in names:
            bare.append(Area("way", o.id, "river", t.get("name:ja") or t["name"], t, [coords]))
        if coords and is_donor(t, "way"):
            donors.append(Area("way", o.id, "river", t.get("name:ja") or t["name"], t, [coords]))
    for a in relations + [d for d in donors if d.type == "relation"]:
        a.lines = [members[ref] for ref in a.member_ways if members.get(ref)]
    found += [a for a in relations if a.lines]
    by_name: dict[str, list[Area]] = defaultdict(list)
    for d in donors:
        by_name[d.name].append(d)
    for line in bare:
        donor = next((d for d in by_name.get(line.name, []) if _near(line.lines, d.lines, DONOR_M)), None)
        if donor is not None:
            line.tags = {**line.tags, **{k: donor.tags[k] for k in ARTICLE_TAGS if k in donor.tags}}
            found.append(line)
    return found


def area_wikidata_ids(pbf: Path) -> set[str]:
    """The Wikidata items of the areas, read without positions, so their articles are known with the spots' items."""
    import osmium
    ids: set[str] = set()
    for o in osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY | osmium.osm.RELATION):
        if len(o.tags) == 0 or "wikidata" not in o.tags:
            continue
        t = {x.k: x.v for x in o.tags}
        osm_type = "node" if o.is_node() else "way" if o.is_way() else "relation"
        if (wanted(t, osm_type) or is_donor(t, osm_type)) and (i := wd.wikidata_id(t)):
            ids.add(i)
    return ids


def area_title(a: Area, state: wd.State | None) -> str | None:
    """The article of an area: its Wikidata item's, when the item is a place (not a city or ward, F-8), else its tag's."""
    if (i := wd.wikidata_id(a.tags)) and state is not None:
        item = state.items.get(i)
        if item is not None:
            return (item.get("jawiki") or "").strip() or None if wd.is_place(item) else None
    return jawiki_tag(a.tags)


def spot_title(tags: dict, values: dict | None) -> str | None:
    """The article of a spot: its checked Wikidata item's (REQ-WIKIDATA D-6), else, without an item, its tag's (F-1)."""
    if values and values.get("jawiki"):
        return values["jawiki"]
    return None if wd.wikidata_id(tags) else jawiki_tag(tags)


def cells_along(lines: list[list[tuple[float, float]]], encode: Callable[[float, float], str]) -> set[str]:
    """The tiles a line passes through: its points, and points every 500 m between them."""
    out: set[str] = set()
    for line in lines:
        for (lat1, lon1), (lat2, lon2) in zip(line, line[1:] or line):
            out.add(encode(lat1, lon1))
            d = wd.distance_m((lat1, lon1), (lat2, lon2))
            n = int(d // STEP_M)
            for k in range(1, n + 1):
                f = k / (n + 1)
                out.add(encode(lat1 + (lat2 - lat1) * f, lon1 + (lon2 - lon1) * f))
            out.add(encode(lat2, lon2))
    return out


def tiles_of(a: Area, encode: Callable[[float, float], str]) -> set[str]:
    if a.kind == "town":
        lat, lon = a.lines[0][0]
        return pl.cells_near(lat, lon, encode)
    return cells_along(a.lines, encode)


def thinned(lines: list[list[tuple[float, float]]]) -> list[tuple[float, float]]:
    """Each line's ends, and points every POINT_STEP_M along it between them."""
    out: list[tuple[float, float]] = []
    for line in lines:
        if not line:
            continue
        out.append(line[0])
        left = POINT_STEP_M
        for (lat1, lon1), (lat2, lon2) in zip(line, line[1:]):
            d = wd.distance_m((lat1, lon1), (lat2, lon2))
            at = left
            while at <= d:
                f = at / d
                out.append((lat1 + (lat2 - lat1) * f, lon1 + (lon2 - lon1) * f))
                at += POINT_STEP_M
            left = at - d
        if len(line) > 1:
            out.append(line[-1])
    return out


def points_by_tile(a: Area, tiles: set[str], encode: Callable[[float, float], str]) -> dict[str, list[float]]:
    """Each of [tiles]' `points` of the area: a town's representative point; a river's or road's thinned line, those
    within POINT_MARGIN_M of the tile (those a little farther when none is, which a tile passed by a short piece may have)."""
    if a.kind == "town":
        lat, lon = a.lines[0][0]
        return {h: [round(lat, 5), round(lon, 5)] for h in tiles}
    pts = list(dict.fromkeys((round(lat, 5), round(lon, 5)) for lat, lon in thinned(a.lines)))
    near: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for p in pts:
        for h in pl.cells_near(p[0], p[1], encode, POINT_MARGIN_M):
            if h in tiles:
                near[h].append(p)
    out = {}
    for h in tiles:
        chosen = near.get(h) or next((c for r in (POINT_STEP_M * 3, STEP_M * 3) if (c := [p for p in pts if h in pl.cells_near(p[0], p[1], encode, r)])), pts[:1])
        out[h] = [x for p in chosen for x in p]
    return out


@dataclass
class Report:
    spots: int = 0
    areas: int = 0
    tiles: int = 0
    bytes: int = 0
    parts: dict = field(default_factory=lambda: defaultdict(int))

    def as_dict(self) -> dict:
        return {**self.__dict__, "parts": dict(self.parts)}


def layer(
    spots: list[tuple[str, float, float, str]], areas: list[tuple[Area, str]], articles: wp.State, encode: Callable[[float, float], str],
    municipal: dict[str, tuple[float, float, list[dict]]] | None = None,
) -> tuple[dict[str, dict], Report]:
    """Each tile's `spots` and `areas` ([spots]: id, position and article; [areas]: the area and its article;
    [municipal]: a spot's position and its entries from the municipalities' lists, put before its article's)."""
    report = Report()
    tiles: dict[str, dict] = defaultdict(lambda: {"spots": {}, "areas": []})
    found: dict[str, tuple[float, float, list[dict]]] = {k: (lat, lon, list(es)) for k, (lat, lon, es) in (municipal or {}).items()}
    for key, lat, lon, title in spots:
        found.setdefault(key, (lat, lon, []))[2].extend(wp.refs(articles.articles.get(title), SPOT_PARTS))
    for key, (lat, lon, entries) in found.items():
        if entries:
            tiles[encode(lat, lon)]["spots"][key] = entries
            report.spots += 1
            for e in entries:
                report.parts[e["part"] if e["source"] == "wikipedia" else e["source"]] += 1
    for a, title in areas:
        entries = wp.refs(articles.articles.get(title), AREA_PARTS)
        if not entries:
            continue
        report.areas += 1
        reached = tiles_of(a, encode)
        points = points_by_tile(a, reached, encode)
        for h in reached:
            tiles[h]["areas"].append({"id": a.key, "name": a.name, "kind": a.kind, "points": points[h], "refs": entries})
    out = {}
    for h, t in tiles.items():
        body: dict = {}
        if t["spots"]:
            body["spots"] = dict(sorted(t["spots"].items(), key=lambda kv: order(kv[0])))
        if t["areas"]:
            body["areas"] = sorted(t["areas"], key=lambda e: order(e["id"]))
        out[h] = body
    report.tiles = len(out)
    return out, report


def order(key: str) -> tuple[int, int]:
    kind, _, number = key.partition("/")
    return ({"node": 0, "way": 1, "relation": 2}[kind], int(number))


def notices(body: dict) -> dict[str, str]:
    """The notices of the licenses the tile's entries have (API-SPOT-TILES「参考の文章の層」)."""
    used = {e["license"] for es in body.get("spots", {}).values() for e in es} | {e["license"] for a in body.get("areas", []) for e in a["refs"]}
    return {k: v for k, v in NOTICES.items() if k in used}


def write(out: Path, tiles: dict[str, dict], generated: str, report: Report) -> dict[str, str]:
    """Writes the layer's files and gives each one's hash without the time, for the manifest's `refsTiles`."""
    hashes = {}
    for h, body in sorted(tiles.items()):
        tile = {
            "format": FORMAT, "version": VERSION, "layer": "refs", "tile": h, "generatedAt": generated,
            "license": LICENSE, "attribution": ATTRIBUTION, "notices": notices(body), **body,
        }
        text = json.dumps(tile, ensure_ascii=False, separators=(",", ":"))
        path = out / "v1" / "refs" / f"{h}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        report.bytes += len(text.encode())
        content = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        hashes[f"refs/{h}"] = hashlib.sha256(f"refs/{h}:{content}".encode()).hexdigest()
    return hashes
