"""The municipalities' representative points the apps find their municipality with (platform AGENT A-14).

    python municipality_points.py <out dir> --isj-cache <folder or s3://bucket/prefix>

One CSV a prefecture, `municipality-points/{pp}.csv` (platform docs/contracts/api/municipality-points.md):
the 大字・町丁目 points of MLIT's 位置参照情報, the same data the local events use (REQ-LOCAL-EVENTS D-9),
with each municipality's 6-digit code and its name with the prefecture. The zips are kept in the same
cache as the events' and fetched once per version. A prefecture whose zip can't be had is left out, so
last week's file stays; the batch goes on.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

import events as ev
import isj

FOLDER = "municipality-points"
HEADER = "code,name,lat,lon"
INDEX = "index.json"
# The apps look 5 km around a point (kit-geo Municipalities), so a prefecture's range is widened by that.
MARGIN_DEG = 0.05


def csv_text(pref: isj.Prefecture) -> str:
    """The prefecture's file: one line a 大字・町丁目 point, the same point once."""
    lines, seen = [HEADER], set()
    for o in pref.oaza:
        if not o.city_code.isdigit() or len(o.city_code) != 5 or not o.city:
            continue
        line = f"{o.city_code}{isj.check_digit(o.city_code)},{pref.name}{o.city},{o.lat:.5f},{o.lon:.5f}"
        if "," in o.city or line in seen:
            continue
        seen.add(line)
        lines.append(line)
    return "\n".join(lines) + "\n"


def write(out: Path, store: ev.IsjStore, prefectures: "Sequence[int]" = range(1, 48)) -> dict:
    """Writes each prefecture's file under [out]; what was made and what failed."""
    folder = out / FOLDER
    folder.mkdir(parents=True, exist_ok=True)
    made, failed = [], {}
    ranges: dict[str, list[float]] = {}
    for p in prefectures:
        try:
            oaza = store.zip("oaza", p)
            if oaza is None:
                raise IOError("no 大字・町丁目 data")
            pref = isj.read(p, None, oaza)
            (folder / f"{p:02d}.csv").write_text(csv_text(pref), encoding="utf-8", newline="\n")
            made.append(f"{p:02d}")
            if pref.oaza:
                ranges[f"{p:02d}"] = bounds(pref)
        except Exception as e:  # noqa: BLE001
            failed[f"{p:02d}"] = str(e)
    # Written only when every prefecture was made: otherwise last week's whole index stays.
    if not failed and len(ranges) == len(prefectures):
        (folder / INDEX).write_text(index_text(ranges), encoding="utf-8", newline="\n")
    return {"made": made, "failed": failed, "version": store.versions["oaza"], "index": not failed}


def bounds(pref: isj.Prefecture) -> list[float]:
    """South, west, north, east around the prefecture's points, widened by [MARGIN_DEG]."""
    lats = [o.lat for o in pref.oaza]
    lons = [o.lon for o in pref.oaza]
    return [round(min(lats) - MARGIN_DEG, 3), round(min(lons) - MARGIN_DEG, 3), round(max(lats) + MARGIN_DEG, 3), round(max(lons) + MARGIN_DEG, 3)]


def index_text(ranges: dict[str, list[float]]) -> str:
    """`municipality-points/index.json`: which prefectures' files a point may need (platform municipality-points.md)."""
    return json.dumps({"version": 1, "prefectures": dict(sorted(ranges.items()))}, separators=(",", ":")) + "\n"


def main(argv: list[str]) -> None:
    from make_tiles import load, save

    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("out", type=Path)
    p.add_argument("--isj-cache", required=True, help="where the 位置参照情報 zips are kept: a folder or s3://<bucket>/<prefix>")
    p.add_argument("--events-config", type=Path, default=Path(__file__).with_name("events_config.json"))
    p.add_argument("--prefectures", type=int, nargs="*", default=None, help="only these prefectures (development's); all when left out")
    a = p.parse_args(argv)
    versions = json.loads(a.events_config.read_text(encoding="utf-8"))["isj"]
    cache = a.isj_cache.rstrip("/")
    store = ev.IsjStore(versions, lambda k: load(f"{cache}/{k}"), lambda k, b: save(f"{cache}/{k}", b, "application/zip"), ev.Http().get)
    made = write(a.out, store, sorted(a.prefectures) if a.prefectures else range(1, 48))
    print(json.dumps({"event": "municipality_points", **made}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
