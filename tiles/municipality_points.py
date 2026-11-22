"""The municipalities' representative points the apps find their municipality with (platform ADR-AGENT A-14).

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

import events as ev
import isj

FOLDER = "municipality-points"
HEADER = "code,name,lat,lon"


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


def write(out: Path, store: ev.IsjStore, prefectures: range = range(1, 48)) -> dict:
    """Writes each prefecture's file under [out]; what was made and what failed."""
    folder = out / FOLDER
    folder.mkdir(parents=True, exist_ok=True)
    made, failed = [], {}
    for p in prefectures:
        try:
            oaza = store.zip("oaza", p)
            if oaza is None:
                raise IOError("no 大字・町丁目 data")
            (folder / f"{p:02d}.csv").write_text(csv_text(isj.read(p, None, oaza)), encoding="utf-8", newline="\n")
            made.append(f"{p:02d}")
        except Exception as e:  # noqa: BLE001
            failed[f"{p:02d}"] = str(e)
    return {"made": made, "failed": failed, "version": store.versions["oaza"]}


def main(argv: list[str]) -> None:
    from make_tiles import load, save

    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("out", type=Path)
    p.add_argument("--isj-cache", required=True, help="where the 位置参照情報 zips are kept: a folder or s3://<bucket>/<prefix>")
    p.add_argument("--events-config", type=Path, default=Path(__file__).with_name("events_config.json"))
    a = p.parse_args(argv)
    versions = json.loads(a.events_config.read_text(encoding="utf-8"))["isj"]
    cache = a.isj_cache.rstrip("/")
    store = ev.IsjStore(versions, lambda k: load(f"{cache}/{k}"), lambda k, b: save(f"{cache}/{k}", b, "application/zip"), ev.Http().get)
    print(json.dumps({"event": "municipality_points", **write(a.out, store)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
