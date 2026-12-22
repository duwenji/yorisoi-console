"""How a spot without an article is tied to a Japanese Wikipedia article by place (platform REQ-SPOT-REFERENCES F-26).

`search` lists the articles near a spot (`list=geosearch`, the main namespace). `candidate` picks the one within
300 m of the spot (of its outline, for a park or a temple's grounds) whose title is its name (as F-8 compares names,
the title's 「（台東区）」 left out). `kinds` asks for the article's Wikidata item and its kinds, and `refusal`
tells why an article isn't the spot's: a disambiguation page, no item, an item that is only a kind that isn't a
place (REQ-WIKIDATA D-6), or kinds that say it is another sort of thing than the spot (a bridge's article for a
park, R-5). The relay uses these for one spot at a time (F-31, `on_request.py`).
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Callable

import events as ev
import municipal as mu
import wikidata as wd

NEAR_M = 300.0
MAX_SEARCH_M = 10_000
LIMIT = 500
QUALIFIER = re.compile(r"\s*[（(][^）)]*[）)]\s*$")

Box = tuple[float, float, float, float]  # south, west, north, east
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


def title_keys(title: str) -> set[str]:
    return mu.name_keys(QUALIFIER.sub("", title))


def box_of(spot: dict) -> Box:
    """South, west, north, east of a tile's spot: its shape's lines (`[lat, lon, ...]`), or its point."""
    values = [v for line in spot.get("shape", {}).get("lines", []) for v in line]
    lats, lons = values[0::2] or [spot["lat"]], values[1::2] or [spot["lon"]]
    return min(lats), min(lons), max(lats), max(lons)


def distance_to(box: Box, lat: float, lon: float) -> float:
    south, west, north, east = box
    return ev.distance_m((lat, lon), (min(max(lat, south), north), min(max(lon, west), east)))


def search_radius(box: Box) -> int:
    """From the box's middle, far enough to reach 300 m around all of it (up to the API's 10 km)."""
    south, west, north, east = box
    half = ev.distance_m((south, west), (north, east)) / 2
    return min(MAX_SEARCH_M, math.ceil(half + NEAR_M))


def search(get: Get, box: Box) -> list[tuple[str, float, float]]:
    south, west, north, east = box
    lat, lon = round((south + north) / 2, 6), round((west + east) / 2, 6)
    body = get({"action": "query", "list": "geosearch", "gscoord": f"{lat}|{lon}", "gsradius": str(search_radius(box)),
                "gsnamespace": "0", "gslimit": str(LIMIT)})
    if "error" in body:
        raise RuntimeError(body["error"].get("code", "error"))
    return [(g["title"], g["lat"], g["lon"]) for g in body.get("query", {}).get("geosearch", [])]


def candidate(tags: dict, box: Box, hits: list[tuple[str, float, float]]) -> tuple[str, int] | str | None:
    """The one article of the spot's name within 300 m, with how far; `two_articles` when there are more; else none."""
    keys = mu.spot_keys(tags)
    if not keys:
        return None
    near = sorted({(t, round(d)) for t, lat, lon in hits if (d := distance_to(box, lat, lon)) <= NEAR_M and keys & title_keys(t)},
                  key=lambda n: (n[1], n[0]))
    if len({t for t, _ in near}) > 1:
        return "two_articles"
    return near[0] if near else None


@dataclass
class Item:
    """An article's Wikidata item: whether the article is a disambiguation page, the item's id, its kinds and their labels."""

    disambiguation: bool = False
    id: str | None = None
    kinds: list[str] = field(default_factory=list)
    labels: list[str] = field(default_factory=list)


def kinds(get: Get, get_wikidata: Get, title: str) -> Item:
    """The article's item and kinds, with the kinds' Japanese labels."""
    body = get({"action": "query", "prop": "pageprops", "ppprop": "wikibase_item|disambiguation", "titles": title, "redirects": "1"})
    pages = [p for p in body.get("query", {}).get("pages", []) if not p.get("missing")]
    if not pages:
        return Item()
    props = pages[0].get("pageprops", {})
    item = Item("disambiguation" in props, props.get("wikibase_item"))
    if item.disambiguation or not item.id:
        return item
    entity = get_wikidata({"action": "wbgetentities", "ids": item.id, "props": "claims"}).get("entities", {}).get(item.id, {})
    claims = entity.get("claims", {}).get(wd.P_KINDS, [])
    item.kinds = sorted({c["mainsnak"]["datavalue"]["value"]["id"] for c in claims
                         if c.get("mainsnak", {}).get("datavalue", {}).get("value", {}).get("id")})
    if item.kinds:
        named = get_wikidata({"action": "wbgetentities", "ids": "|".join(item.kinds), "props": "labels", "languages": "ja"})
        item.labels = [named.get("entities", {}).get(k, {}).get("labels", {}).get("ja", {}).get("value", "") for k in item.kinds]
    return item


def refusal(tags: dict, item: Item) -> str | None:
    """Why the article isn't the spot's (F-26), or none when it is."""
    if item.disambiguation:
        return "disambiguation"
    if not item.id:
        return "no_item"
    if item.kinds and set(item.kinds) <= wd.NOT_PLACES:
        return "not_a_place"
    spot_sort, article_sorts = sort_of(tags), sorts_of(item.labels)
    if spot_sort and article_sorts and spot_sort not in article_sorts:
        return "another_sort"
    return None
