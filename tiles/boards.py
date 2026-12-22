"""OSM information boards' texts for the `refs` layer (platform REQ-SPOT-REFERENCES F-28).

A board (`tourism=information` with `information=board`) tells of what stands by it: its `inscription` (else its
`description`) goes to the nearest spot within 50 m as a 参考の文章, tidied as the municipalities' texts are and cut at
300 characters; one under 30 characters says too little. The text is the OSM data's, under ODbL 1.0.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

import municipal as mu
import wikipedia as wp

NEAR_M = 50.0
LIMIT = 300
SOURCE = "osm-board"
PUBLISHER = "OpenStreetMap"
LICENSE = "ODbL-1.0"
# About 110 m of latitude a cell: a board's spots within 50 m are in its cell or the eight around it.
CELL = 0.001


def is_board(tags: dict) -> bool:
    return tags.get("tourism") == "information" and tags.get("information") == "board" and bool(tags.get("inscription") or tags.get("description"))


def text_of(tags: dict) -> str | None:
    """The board's text, tidied and cut at 300 at a sentence's end; None when under 30 characters."""
    raw = (tags.get("inscription") or tags.get("description") or "").strip()
    text = mu.sentence(raw)
    if len(text) < wp.MIN_CHARS:
        return None
    return wp.cut(text, LIMIT)


@dataclass
class Board:
    key: str
    lat: float
    lon: float
    tags: dict
    # Its last edit's date: the text's 取った日, so a board's tile changes only when the board does. "" when unknown.
    edited: str = ""


@dataclass
class Report:
    boards: int = 0
    attached: int = 0
    no_spot: int = 0
    short: int = 0

    def as_dict(self) -> dict:
        return {"boards": self.boards, "attached": self.attached, "noSpot": self.no_spot, "short": self.short}


def _distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    dy = (a[0] - b[0]) * 111_320.0
    dx = (a[1] - b[1]) * 111_320.0 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(dx, dy)


def attach(boards: list[Board], spots: list[tuple[str, float, float]], retrieved: str) -> tuple[dict[str, list[dict]], Report]:
    """Each spot's board entry (the longest text when several boards are nearest to it), and what was done. [retrieved]
    (the data's date) stands for a board's last edit when the extract has none."""
    report = Report(boards=len(boards))
    cells: dict[tuple[int, int], list[tuple[str, float, float]]] = defaultdict(list)
    for s in spots:
        cells[(int(s[1] // CELL), int(s[2] // CELL))].append(s)
    chosen: dict[str, tuple[str, Board]] = {}
    for b in boards:
        text = text_of(b.tags)
        if text is None:
            report.short += 1
            continue
        cy, cx = int(b.lat // CELL), int(b.lon // CELL)
        near = [
            (_distance_m((b.lat, b.lon), (lat, lon)), sid)
            for dy in (-1, 0, 1) for dx in (-1, 0, 1) for sid, lat, lon in cells.get((cy + dy, cx + dx), ())
        ]
        near = [n for n in near if n[0] <= NEAR_M]
        if not near:
            report.no_spot += 1
            continue
        sid = min(near)[1]
        old = chosen.get(sid)
        if old is None or (len(text), b.key) > (len(old[0]), old[1].key):
            chosen[sid] = (text, b)
        report.attached += 1
    out = {
        sid: [{
            "source": SOURCE, "part": "summary", "text": text, "title": b.tags.get("name:ja") or b.tags.get("name") or "説明板",
            "publisher": PUBLISHER, "url": f"https://www.openstreetmap.org/{b.key}", "license": LICENSE, "retrieved": b.edited or retrieved,
        }]
        for sid, (text, b) in sorted(chosen.items())
    }
    return out, report
