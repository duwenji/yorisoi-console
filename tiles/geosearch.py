"""The Japanese Wikipedia's articles found by place for the spots without one (platform REQ-SPOT-REFERENCES F-26).

The spots without an article (F-1 gave them none) are grouped into cells of 0.005° (about 500 m). For each cell
`list=geosearch` (the main namespace) lists the articles within 700 m of its middle, which covers 300 m around every
spot in it; a spot with an outline is in every cell its outline reaches (up to 3 × 3, else only its middle's). A spot
takes the one article within 300 m of it (of its outline, for a park or a temple's grounds) whose title is its name (as F-8 compares names, the title's
「（台東区）」 left out), when the article's Wikidata item isn't only a kind that isn't a place (REQ-WIKIDATA D-6) and its
kinds don't say it is another sort of thing than the spot (a bridge's article for a park, R-5).

What the cells gave and what the articles' items are is kept (`State`) under `_state/`: a cell is asked again after
90 days, an article's item after 90 days too, and only so many cells are asked a run (`MAX_CELLS`); the rest wait
for a later week. The articles found then go the way of F-1〜F-3 (`wikipedia.Fetcher`), and the batch tells the
operator how many were found and shows some of them, so the developer can read them (R-5).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Callable

import events as ev
import municipal as mu
import wikidata as wd
import wikipedia as wp

CELL = 0.005
SEARCH_M = 700
NEAR_M = 300.0
LIMIT = 500
MAX_CELLS = 5_000
REVISIT = timedelta(days=90)
SAMPLES = 100
QUALIFIER = re.compile(r"\s*[（(][^）)]*[）)]\s*$")

Spot = tuple[str, float, float, dict, tuple[float, float, float, float]]  # id, position, tags, south-west-north-east
Get = Callable[[dict], dict]


def sort_of(tags: dict) -> str | None:
    """What sort of thing a spot is, for the comparison with its article's kinds; none when it can't be told."""
    if tags.get("bridge") not in (None, "no") or tags.get("man_made") == "bridge":
        return "bridge"
    if tags.get("leisure") in ("park", "garden") or tags.get("tourism") == "theme_park":
        return "park"
    if tags.get("amenity") == "place_of_worship":
        return {"buddhist": "temple", "shinto": "shrine", "christian": "church"}.get(tags.get("religion", ""))
    if tags.get("railway") in ("station", "halt") or tags.get("public_transport") == "station":
        return "station"
    if "waterway" in tags:
        return "river"
    if tags.get("natural") in ("peak", "volcano"):
        return "mountain"
    if tags.get("amenity") in ("school", "university", "college"):
        return "school"
    if tags.get("historic") == "castle":
        return "castle"
    return None


# The sorts the kinds' Japanese labels tell, by a word they contain or end with.
CONTAINS = {"公園": "park", "庭園": "park", "寺院": "temple", "神社": "shrine", "教会": "church", "河川": "river",
            "学校": "school", "大学": "school", "城郭": "castle"}
ENDS = {"橋": "bridge", "駅": "station", "寺": "temple", "川": "river", "山": "mountain", "城": "castle", "宮": "shrine"}


def sorts_of(labels: list[str]) -> set[str]:
    out = set()
    for label in labels:
        out |= {s for w, s in CONTAINS.items() if w in label}
        out |= {s for w, s in ENDS.items() if label.endswith(w)}
    return out


def cell_of(lat: float, lon: float) -> str:
    return f"{int(lat // CELL)},{int(lon // CELL)}"


def cells_of(lat: float, lon: float, box: tuple[float, float, float, float]) -> list[str]:
    south, west, north, east = box
    ys = range(int(south // CELL), int(north // CELL) + 1)
    xs = range(int(west // CELL), int(east // CELL) + 1)
    if len(ys) * len(xs) > 9:
        return [cell_of(lat, lon)]
    return [f"{y},{x}" for y in ys for x in xs]


def distance_to(box: tuple[float, float, float, float], lat: float, lon: float) -> float:
    south, west, north, east = box
    return ev.distance_m((lat, lon), (min(max(lat, south), north), min(max(lon, west), east)))


def middle(cell: str) -> tuple[float, float]:
    y, x = (int(v) for v in cell.split(","))
    return round((y + 0.5) * CELL, 6), round((x + 0.5) * CELL, 6)


def title_keys(title: str) -> set[str]:
    return mu.name_keys(QUALIFIER.sub("", title))


@dataclass
class State:
    """`cells`: each cell's day asked and articles (title, lat, lon); `items`: each article's day asked, whether it is
    a disambiguation page, its Wikidata item and its kinds; `labels`: the kinds' Japanese labels."""

    cells: dict[str, dict] = field(default_factory=dict)
    items: dict[str, dict] = field(default_factory=dict)
    labels: dict[str, str] = field(default_factory=dict)

    def to_json(self) -> bytes:
        body = {"cells": self.cells, "items": self.items, "labels": self.labels}
        return gzip.compress(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)

    @staticmethod
    def from_json(data: bytes | None) -> "State":
        if not data:
            return State()
        body = json.loads(gzip.decompress(data))
        return State(body.get("cells", {}), body.get("items", {}), body.get("labels", {}))


@dataclass
class Report:
    spots: int = 0
    cells: int = 0
    asked: int = 0
    full: int = 0
    pending: int = 0
    failed: int = 0
    found: int = 0
    skipped: Counter = field(default_factory=Counter)
    samples: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {**{k: v for k, v in self.__dict__.items() if k not in ("skipped", "samples")},
                "skipped": dict(sorted(self.skipped.items())), "samples": self.samples}


class Finder:
    def __init__(self, get: Get = wp.http_get, get_wikidata: Get = wd.http_get, today: Callable[[], date] = date.today,
                 max_cells: int = MAX_CELLS):
        self.get, self.get_wikidata, self.today, self.max_cells = get, get_wikidata, today, max_cells

    def find(self, spots: list[Spot], old: State) -> tuple[dict[str, str], State, Report]:
        """Each spot's article found by place, by the spot's id; what to keep for next week; what to tell the operator."""
        today = self.today()
        report = Report(spots=len(spots))
        wanted = sorted({c for _, lat, lon, _, box in spots for c in cells_of(lat, lon, box)})
        report.cells = len(wanted)
        cells = {c: old.cells[c] for c in wanted if c in old.cells}
        stale = [c for c in wanted if c not in cells or date.fromisoformat(cells[c]["at"]) + REVISIT <= today]
        # Cells never asked first, then the oldest.
        stale.sort(key=lambda c: (c in cells, cells.get(c, {}).get("at", ""), c))
        for c in stale[: self.max_cells]:
            try:
                hits = self.search(c)
            except Exception:  # noqa: BLE001 - asked again next week; last time's articles stay
                report.failed += 1
                continue
            report.asked += 1
            report.full += len(hits) >= LIMIT
            cells[c] = {"at": today.isoformat(), "hits": hits}
        report.pending = max(0, len(stale) - self.max_cells)

        candidates: dict[str, tuple[str, float]] = {}
        for sid, lat, lon, tags, box in spots:
            keys = mu.spot_keys(tags)
            if not keys:
                continue
            hits = {tuple(h) for c in cells_of(lat, lon, box) for h in cells.get(c, {}).get("hits", [])}
            near = [(t, d) for t, tlat, tlon in sorted(hits) if (d := distance_to(box, tlat, tlon)) <= NEAR_M and keys & title_keys(t)]
            if len({t for t, _ in near}) > 1:
                report.skipped["two_articles"] += 1
            elif near:
                candidates[sid] = min(near, key=lambda n: n[1])

        items = self.kinds(sorted({t for t, _ in candidates.values()}), old, today)
        found: dict[str, str] = {}
        samples: list[dict] = []
        where = {sid: (lat, lon, tags) for sid, lat, lon, tags, _ in spots}
        for sid, (title, distance) in sorted(candidates.items()):
            item = items.get(title)
            if item is None:
                report.skipped["not_checked"] += 1
                continue
            if item.get("disambiguation"):
                report.skipped["disambiguation"] += 1
                continue
            if not item.get("id"):
                report.skipped["no_item"] += 1
                continue
            kinds = set(item.get("kinds", []))
            if kinds and kinds <= wd.NOT_PLACES:
                report.skipped["not_a_place"] += 1
                continue
            tags = where[sid][2]
            spot_sort, article_sorts = sort_of(tags), sorts_of([items.labels.get(k, "") for k in sorted(kinds)])
            if spot_sort and article_sorts and spot_sort not in article_sorts:
                report.skipped["another_sort"] += 1
                continue
            found[sid] = title
            samples.append({"spot": sid, "name": tags.get("name", ""), "title": title, "url": wp.url_of(title),
                                       "meters": round(distance), "kinds": [items.labels.get(k, k) for k in sorted(kinds)]})
        report.found = len(found)
        # Spread over the region, the same ones each week while they stay found.
        report.samples = sorted(samples, key=lambda s: hashlib.sha1(s["spot"].encode()).hexdigest())[:SAMPLES]
        return found, State(cells, dict(items), items.labels), report

    def search(self, cell: str) -> list[list]:
        lat, lon = middle(cell)
        body = self.get({"action": "query", "list": "geosearch", "gscoord": f"{lat}|{lon}", "gsradius": str(SEARCH_M),
                         "gsnamespace": "0", "gslimit": str(LIMIT)})
        if "error" in body:
            raise RuntimeError(body["error"].get("code", "error"))
        return [[g["title"], g["lat"], g["lon"]] for g in body.get("query", {}).get("geosearch", [])]

    def kinds(self, titles: list[str], old: State, today: date) -> "Items":
        """The articles' items and kinds (kept ones less than 90 days old as they are), with the kinds' labels."""
        out = Items({t: old.items[t] for t in titles if t in old.items and date.fromisoformat(old.items[t]["at"]) + REVISIT > today},
                    dict(old.labels))
        asked = [t for t in titles if t not in out]
        for chunk in wd.chunks(asked):
            try:
                body = self.get({"action": "query", "prop": "pageprops", "ppprop": "wikibase_item|disambiguation",
                                 "titles": "|".join(chunk), "redirects": "1"})
            except Exception:  # noqa: BLE001
                continue
            query = body.get("query", {})
            renamed = {n["from"]: n["to"] for n in query.get("normalized", []) + query.get("redirects", [])}
            pages = {p["title"]: p for p in query.get("pages", []) if not p.get("missing")}
            for t in chunk:
                name = renamed.get(renamed.get(t, t), renamed.get(t, t))
                if (p := pages.get(name)) is not None:
                    props = p.get("pageprops", {})
                    out[t] = {"at": today.isoformat(), "disambiguation": "disambiguation" in props, "id": props.get("wikibase_item")}
        ids = sorted({i["id"] for t in asked if (i := out.get(t)) and i.get("id")})
        kinds_of: dict[str, list[str]] = {}
        for chunk in wd.chunks(ids):
            try:
                body = self.get_wikidata({"action": "wbgetentities", "ids": "|".join(chunk), "props": "claims"})
            except Exception:  # noqa: BLE001
                continue
            for i, e in body.get("entities", {}).items():
                claims = e.get("claims", {}).get(wd.P_KINDS, [])
                kinds_of[i] = sorted({c["mainsnak"]["datavalue"]["value"]["id"] for c in claims
                                      if c.get("mainsnak", {}).get("datavalue", {}).get("value", {}).get("id")})
        for t in asked:
            item = out.get(t)
            if item and item.get("id"):
                if item["id"] not in kinds_of:
                    del out[t]  # its kinds couldn't be had: not checked, asked again next week
                else:
                    item["kinds"] = kinds_of[item["id"]]
        unlabelled = sorted({k for i in out.values() for k in i.get("kinds", [])} - set(out.labels))
        for chunk in wd.chunks(unlabelled):
            try:
                body = self.get_wikidata({"action": "wbgetentities", "ids": "|".join(chunk), "props": "labels", "languages": "ja"})
            except Exception:  # noqa: BLE001
                continue
            for i, e in body.get("entities", {}).items():
                out.labels[i] = e.get("labels", {}).get("ja", {}).get("value", "")
        return out


class Items(dict):
    """The articles' items, by title, with the kinds' labels."""

    def __init__(self, items: dict[str, dict], labels: dict[str, str]):
        super().__init__(items)
        self.labels = labels
