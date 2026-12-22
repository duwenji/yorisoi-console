"""Puts the tiles `make_tiles.py` wrote into the bucket the CDN serves (platform API-SPOT-TILES).

    python publish.py <out dir>      (BUCKET, DISTRIBUTION_ID in the environment)

Only the tiles whose content changed are uploaded, so the others keep their ETag (ST-5). Tiles no
longer made are deleted. Stops without changing anything when the tiles or the elements in them
dropped by more than a tenth since last time (platform API-SPOT-TILES S-6): the previous week's
tiles stay. `--force` publishes anyway. Exits with 3 after publishing when the Wikidata values
were last week's because too few items could be fetched (platform REQ-WIKIDATA F-8), so the
operator is told.

The events layer (platform REQ-LOCAL-EVENTS) is published by its own list in the manifest,
`eventTiles`, and isn't counted in the drop check: the number of events changes from week to
week. When the manifest has no `eventTiles` (the events failed, F-6b), last week's events tiles
stay as they were. With TOPIC_ARN in the environment, the week's summary of the events goes to
the operator (F-21, F-22).

The refs layer (platform API-SPOT-TILES ST-15) is published by its own list too, `refsTiles`, and
isn't counted in the drop check. When the manifest has no `refsTiles` (the articles failed), last
week's refs tiles stay as they were.

The other delivered files (the municipalities' representative points, platform AGENT A-14) are
put at their own paths when their content changed, and never deleted: a prefecture not made this
week keeps last week's file.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import boto3
from botocore.exceptions import ClientError

STATE = "_state/manifest.json"
CACHE_CONTROL = "public, max-age=3600"
MAX_DROP = 0.1
# The delivered files outside v1/ and their types (platform AGENT A-14・A-26).
FILES = {"municipality-points": "text/csv; charset=utf-8"}
# A file of another type in those folders (the points' index).
TYPES = {".json": "application/json"}

LICENSE = """yorisoi spot tiles

These tiles are a database made from OpenStreetMap and are made available under the Open Database
License 1.0 (ODbL): https://opendatacommons.org/licenses/odbl/1-0/
Attribution: © OpenStreetMap contributors (https://www.openstreetmap.org/copyright)

Source: Geofabrik's extract of Japan (https://download.geofabrik.de/asia/japan.html)
OpenStreetMap data as of: {timestamp}

The spots' `wikidata` values come from Wikidata (https://www.wikidata.org/), whose data is
available under CC0 1.0: https://creativecommons.org/publicdomain/zero/1.0/
Format: https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-SPOT-TILES.md
{events}"""

EVENTS_LICENSE = """
The events layer (v1/events/) is part of the same database. The contents of each event (its name,
summary and the like) stay under the license of the municipality's list it comes from, named in
the event's `source`. The operator chose the events, gave them positions and changed their shape.
The lists used:
{sources}
The positions come from MLIT's 位置参照情報, edited by the operator (yorisoi):
{isj}
"""


def total(manifest: dict) -> int:
    return sum(manifest["counts"].values())


def dropped(old: dict | None, new: dict) -> str | None:
    """Why the new tiles look broken next to the old ones, if they do."""
    if not old:
        return None
    if len(new["tiles"]) < len(old["tiles"]) * (1 - MAX_DROP):
        return f"tiles dropped from {len(old['tiles'])} to {len(new['tiles'])}"
    if total(new) < total(old) * (1 - MAX_DROP):
        return f"elements dropped from {total(old)} to {total(new)}"
    return None


def changes(old: dict | None, new: dict, key: str = "tiles") -> tuple[list[str], list[str]]:
    """The tiles to upload and the ones to delete."""
    before = (old or {}).get(key, {})
    upload = [k for k, h in new[key].items() if before.get(k) != h]
    delete = [k for k in before if k not in new[key]]
    return upload, delete


def delivered(out: Path) -> dict[str, str]:
    """The delivered files made this week, by their path, with their content's hash."""
    found = {}
    for folder in FILES:
        for f in sorted((out / folder).glob("*")) if (out / folder).is_dir() else []:
            found[f"{folder}/{f.name}"] = hashlib.sha256(f.read_bytes()).hexdigest()
    return found


def keep_files(old: dict | None, new: dict, made: dict[str, str]) -> tuple[dict, list[str]]:
    """The manifest with the delivered files (last week's stay when not made), and the ones to upload."""
    before = (old or {}).get("files", {})
    upload = [k for k, h in made.items() if before.get(k) != h]
    return {**new, "files": {**before, **made}}, upload


def keep_events(old: dict | None, new: dict) -> dict:
    """When the events failed (no `eventTiles`), last week's events layer and its sources stay (F-6b)."""
    if "eventTiles" in new or not old or "eventTiles" not in old:
        return new
    kept = {k: v for k, v in (old.get("events") or {}).items() if k in ("sources", "isjFiles")}
    return {**new, "eventTiles": old["eventTiles"], "events": {**(new.get("events") or {}), **kept, "kept": True}}


def keep_refs(old: dict | None, new: dict) -> dict:
    """When the refs failed (no `refsTiles`), last week's refs layer stays."""
    if "refsTiles" in new or not old or "refsTiles" not in old:
        return new
    return {**new, "refsTiles": old["refsTiles"], "refs": {**(new.get("refs") or {}), "kept": True}}


PLACES_LICENSE = """
The towns' readings in the base tiles (`places`) are made by the operator (yorisoi) from MLIT's
位置参照情報 (大字・町丁目レベル) and Japan Post's postal code data: 位置参照情報（国土交通省）と
郵便番号データ（日本郵便株式会社、{ken_all}）を加工して作成
{isj}"""

REFS_LICENSE = """
The refs layer (v1/refs/) is NOT part of the database above: it is text from the Japanese Wikipedia
(https://ja.wikipedia.org/), available under CC BY-SA 4.0
(https://creativecommons.org/licenses/by-sa/4.0/), and from the municipalities' open data
(観光施設一覧・文化財一覧・公園一覧, under CC BY, CC0 1.0 or the Public Data License 1.0, as each entry's `license` says). The
operator (yorisoi) cut and tidied it (removed readings, footnote marks and contact details, and
shortened it at a sentence's end); the layer is made available under CC BY-SA 4.0 too. Each entry names
its source (`publisher`, `title`, `url`) and its license.
"""

POINTS_LICENSE = """
The municipalities' representative points (municipality-points/) are made from MLIT's 位置参照情報
(大字・町丁目レベル), edited by the operator (yorisoi): 位置参照情報（国土交通省）を加工して作成
Format: https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/api/municipality-points.md
"""


def license_text(manifest: dict) -> str:
    ev = manifest.get("events") or {}
    events = ""
    if manifest.get("eventTiles"):
        sources = "".join(f"- {s['publisher']}「{s['title']}」 {s['page']} ({s['license']})\n" for s in ev.get("sources", []))
        isj = "".join(f"- {f}\n" for f in ev.get("isjFiles", []))
        events = EVENTS_LICENSE.format(sources=sources, isj=isj)
    places = manifest.get("places") or {}
    if places.get("towns"):
        events += PLACES_LICENSE.format(ken_all=places["kenAll"], isj="".join(f"- {f}\n" for f in places.get("isjFiles", [])))
    if manifest.get("refsTiles"):
        events += REFS_LICENSE
    if any(k.startswith("municipality-points/") for k in manifest.get("files", {})):
        events += POINTS_LICENSE
    return LICENSE.format(timestamp=manifest["osmTimestamp"], events=events)


def summary(manifest: dict) -> str | None:
    """The week's events in a few lines for the operator (F-21, F-22), or None when there were none to make."""
    ev = manifest.get("events")
    if not ev:
        return None
    lines = ["地域の催し（REQ-LOCAL-EVENTS）の今週のまとめ", ""]
    if ev.get("failed"):
        lines += [f"催しを作れませんでした: {ev['failed']}", "前の週の催しの層をそのまま残しました。", ""]
    else:
        lines += [f"催し {ev.get('events', 0)} 件・タイル {ev.get('tiles', 0)} 枚", ""]
    if ev.get("new"):
        lines += ["新しく見つかったデータセット:"] + [f"- {u}" for u in ev["new"]] + [""]
    datasets = ev.get("datasets", {})
    if datasets:
        top = sorted(datasets.items(), key=lambda kv: -(kv[1].get("kept", 0) * 1000 + kv[1].get("read", 0)))[:15]
        lines += ["データセットごと（残した・読んだ・日付で外した・期間外・種類で外した・位置で外した）:"]
        lines += [
            f"- {u}: {c.get('kept', 0)}・{c.get('read', 0)}・{c.get('no_date', 0)}・{c.get('out_of_window', 0)}・{c.get('kind', 0)}・{c.get('no_place', 0)}"
            + ("（取れず）" if c.get("fetch_failed") else "") + ("（標準の形でない）" if c.get("not_standard") else "")
            for u, c in top
        ]
        lines.append("")
    if ev.get("words"):
        lines += ["言葉ごと: " + "、".join(f"{w} {n}" for w, n in list(ev["words"].items())[:20]), ""]
    isj = ev.get("isj") or {}
    if isj.get("next"):
        lines += [f"位置参照情報の新しい版が出ています: {isj['next']}（events_config.json の isj を上げる）", ""]
    if ev.get("errors"):
        lines += ["エラー:"] + [f"- {e}" for e in ev["errors"][:20]]
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("out", type=Path)
    p.add_argument("--force", action="store_true", help="publish even when the tiles dropped")
    a = p.parse_args(argv)
    bucket, distribution = os.environ["BUCKET"], os.environ["DISTRIBUTION_ID"]
    s3 = boto3.client("s3")

    new = json.loads((a.out / "manifest.json").read_text(encoding="utf-8"))
    try:
        old = json.loads(s3.get_object(Bucket=bucket, Key=STATE)["Body"].read())
    except ClientError as e:
        if e.response["Error"]["Code"] not in ("NoSuchKey", "404"):
            raise
        old = None

    why = dropped(old, new)
    if why and not a.force:
        print(json.dumps({"event": "not_published", "reason": why}), flush=True)
        return 2

    new = keep_events(old, new)
    new = keep_refs(old, new)
    new, files = keep_files(old, new, delivered(a.out))
    upload, delete = changes(old, new)
    if "eventTiles" in new:
        up, down = changes(old, new, "eventTiles")
        upload, delete = upload + up, delete + down
    if "refsTiles" in new:
        up, down = changes(old, new, "refsTiles")
        upload, delete = upload + up, delete + down

    def put(key: str) -> None:
        body = (a.out / "v1" / f"{key}.json").read_bytes()
        # mtime=0: the same tile gzips to the same bytes.
        s3.put_object(
            Bucket=bucket, Key=f"v1/{key}.json", Body=gzip.compress(body, mtime=0),
            ContentType="application/json", ContentEncoding="gzip", CacheControl=CACHE_CONTROL,
        )

    with ThreadPoolExecutor(32) as pool:
        list(pool.map(put, upload))
    for i in range(0, len(delete), 1000):
        s3.delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": f"v1/{k}.json"} for k in delete[i : i + 1000]]})
    for key in files:
        s3.put_object(
            Bucket=bucket, Key=key, Body=gzip.compress((a.out / key).read_bytes(), mtime=0),
            ContentType=TYPES.get(Path(key).suffix, FILES[key.split("/")[0]]), ContentEncoding="gzip", CacheControl=CACHE_CONTROL,
        )
    s3.put_object(
        Bucket=bucket, Key="LICENSE.txt", Body=license_text(new).encode(),
        ContentType="text/plain; charset=utf-8", CacheControl=CACHE_CONTROL,
    )
    s3.put_object(Bucket=bucket, Key=STATE, Body=json.dumps(new).encode(), ContentType="application/json")
    paths = (["/v1/*"] if upload or delete else []) + sorted({f"/{k.split('/')[0]}/*" for k in files})
    if paths:
        paths.append("/LICENSE.txt")
        boto3.client("cloudfront").create_invalidation(
            DistributionId=distribution,
            InvalidationBatch={"Paths": {"Quantity": len(paths), "Items": paths}, "CallerReference": str(time.time())},
        )
    print(json.dumps({"event": "published", "uploaded": len(upload), "deleted": len(delete), "files": len(files), "tiles": len(new["tiles"]), **new["counts"]}), flush=True)
    if (topic := os.environ.get("TOPIC_ARN")) and (text := summary(new)):
        boto3.client("sns").publish(TopicArn=topic, Subject="Yorisoi spot tiles: 地域の催しのまとめ", Message=text)
    if (new.get("refs") or {}).get("failed") or (new.get("refs") or {}).get("wikipedia", {}).get("stale"):
        print(json.dumps({"event": "refs_stale", **(new.get("refs") or {})}, ensure_ascii=False), flush=True)
        return 3
    if new.get("wikidata", {}).get("stale"):
        print(json.dumps({"event": "wikidata_stale", **new["wikidata"]}), flush=True)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
