"""The relay's search, on an app's request, for the Wikipedia article of one spot without one
(platform REQ-SPOT-REFERENCES F-26・F-29〜F-37, API-AI-RELAY `POST /v1/refs`).

`find` reads the spot from the base tile being served (its name, place, shape and tags: nothing comes from the app,
F-30), and answers from what was kept when the spot was asked before (F-33). Otherwise it asks Wikipedia near the
spot, ties the article as `geosearch.py` does (F-26・F-31), takes its text as the batch does (F-1〜F-3), and adds it
to the spot's place in the served refs layer, written only if the tile is still as it was read (F-32). What it
found, or why it found nothing, goes in `_state/refs-on-request/{tile}.json`; the batch reads the articles found
there and keeps them up to date (F-34). The relay's Python function is `handler`.
"""

from __future__ import annotations

import gzip
import json
import os
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Callable, Protocol

import geosearch as gs
import refs as rf
import wikidata as wd
import wikipedia as wp

STATE = "_state/refs-on-request"
AGAIN_AFTER = timedelta(days=90)
TRIES = 4
CACHE_CONTROL = "public, max-age=3600"
TILE = re.compile(r"^[0-9b-hjkmnp-z]{5}$")
SPOT = re.compile(r"^(node|way|relation)/[1-9][0-9]{0,18}$")


class Conflict(Exception):
    """The object changed since it was read."""


class BadRequest(Exception):
    pass


class Store(Protocol):
    def get(self, key: str) -> tuple[bytes | None, str | None]:
        """The object's bytes (unzipped) and ETag; none when it isn't there."""

    def put(self, key: str, body: bytes, etag: str | None, served: bool) -> None:
        """Writes the object only if its ETag is still [etag] (only if it isn't there, when none); raises Conflict."""


@dataclass
class Answer:
    status: str  # found, none
    refs: list[dict]
    asked: bool  # whether Wikipedia was asked (the relay's daily count, F-35)

    def as_dict(self) -> dict:
        return {"status": self.status, "refs": self.refs, "asked": self.asked}


def base_spot(store: Store, tile: str, spot: str) -> dict:
    body, _ = store.get(f"v1/base/{tile}.json")
    found = next((s for s in json.loads(body)["spots"] if s["id"] == spot), None) if body else None
    if found is None or not found.get("tags", {}).get("name"):
        raise BadRequest("the spot isn't in the tile, or has no name")
    return found


def wikipedia_of(store: Store, tile: str, spot: str) -> list[dict]:
    body, _ = store.get(f"v1/refs/{tile}.json")
    return [e for e in (json.loads(body).get("spots", {}).get(spot, []) if body else []) if e["source"] == "wikipedia"]


def update(store: Store, key: str, change: Callable[[dict | None], dict], served: bool) -> None:
    """Reads the object, changes it and writes it back unless someone wrote it in between; tries again then."""
    for _ in range(TRIES):
        body, etag = store.get(key)
        out = change(json.loads(body) if body else None)
        try:
            store.put(key, json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode(), etag, served)
            return
        except Conflict:
            continue
    raise Conflict(key)


def with_entries(tile: str, spot: str, entries: list[dict], generated: str) -> Callable[[dict | None], dict]:
    """The refs tile with [entries] as the spot's Wikipedia entries, after its other sources' (F-32)."""

    def change(old: dict | None) -> dict:
        body = {"spots": dict((old or {}).get("spots", {})), **({"areas": old["areas"]} if old and old.get("areas") else {})}
        kept = [e for e in body["spots"].get(spot, []) if e["source"] != "wikipedia"]
        if kept or entries:
            body["spots"][spot] = kept + entries
        else:
            body["spots"].pop(spot, None)
        body["spots"] = dict(sorted(body["spots"].items(), key=lambda kv: rf.order(kv[0])))
        if not body["spots"]:
            del body["spots"]
        return {
            "format": rf.FORMAT, "version": rf.VERSION, "layer": "refs", "tile": tile,
            "generatedAt": (old or {}).get("generatedAt", generated), "license": rf.LICENSE, "attribution": rf.ATTRIBUTION,
            "notices": rf.notices(body), **body,
        }

    return change


def with_record(spot: str, record: dict) -> Callable[[dict | None], dict]:
    def change(old: dict | None) -> dict:
        spots = dict((old or {}).get("spots", {}))
        spots[spot] = record
        return {"spots": dict(sorted(spots.items()))}

    return change


def find(tile: str, spot: str, store: Store, get: gs.Get, get_wikidata: gs.Get, today: date, now: str) -> Answer:
    if not TILE.match(tile or "") or not SPOT.match(spot or ""):
        raise BadRequest("tile and spot are a geohash of 5 and a spot's id")
    state_key = f"{STATE}/{tile}.json"
    body, _ = store.get(state_key)
    kept = (json.loads(body).get("spots", {}) if body else {}).get(spot)
    if kept and kept["status"] == "removed":
        return Answer("none", [], False)
    if kept and kept["status"] == "none" and date.fromisoformat(kept["at"]) + AGAIN_AFTER > today:
        return Answer("none", [], False)
    if kept and kept["status"] == "found" and (entries := wikipedia_of(store, tile, spot)):
        return Answer("found", entries, False)

    s = base_spot(store, tile, spot)
    tags, box = s["tags"], gs.box_of(s)
    record = {"name": tags["name"], "at": today.isoformat()}
    picked = gs.candidate(tags, box, gs.search(get, box))
    entries: list[dict] = []
    if picked is None or isinstance(picked, str):
        record |= {"status": "none", "why": picked or "no_article"}
    else:
        title, meters = picked
        item = gs.kinds(get, get_wikidata, title)
        record |= {"title": title, "meters": meters, "kinds": item.labels}
        if why := gs.refusal(tags, item):
            record |= {"status": "none", "why": why}
        else:
            articles, _ = wp.Fetcher(get, lambda: datetime.now(timezone.utc)).refresh({title: False}, wp.State())
            entries = wp.refs(articles.articles.get(title), rf.SPOT_PARTS)
            record |= {"status": "found"} if entries else {"status": "none", "why": "no_text"}
    if entries:
        update(store, f"v1/refs/{tile}.json", with_entries(tile, spot, entries, now), served=True)
    update(store, state_key, with_record(spot, record), served=False)
    return Answer(record["status"], entries, True)


def remove(tile: str, spot: str, store: Store, today: date, now: str) -> None:
    """Takes a tie out (F-37): its text out of the refs layer, and the spot marked so it isn't tied again."""
    update(store, f"v1/refs/{tile}.json", with_entries(tile, spot, [], now), served=True)

    def change(old: dict | None) -> dict:
        record = dict((old or {}).get("spots", {}).get(spot, {}))
        return with_record(spot, record | {"status": "removed", "removedAt": today.isoformat()})(old)

    update(store, f"{STATE}/{tile}.json", change, served=False)


def found_titles(states: dict[str, dict]) -> dict[str, tuple[str, str]]:
    """The articles found by request, by spot: its tile and the title (F-34). [states]: each tile's kept file."""
    return {sid: (tile, r["title"]) for tile, body in sorted(states.items()) for sid, r in body.get("spots", {}).items()
            if r.get("status") == "found" and r.get("title")}


# ---- the relay's function ----


class S3Store:
    def __init__(self, bucket: str, client=None):
        import boto3
        from botocore.exceptions import ClientError

        self.bucket, self.s3, self.error = bucket, client or boto3.client("s3"), ClientError

    def get(self, key: str) -> tuple[bytes | None, str | None]:
        try:
            o = self.s3.get_object(Bucket=self.bucket, Key=key)
        except self.error as e:
            if e.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None, None
            raise
        raw = o["Body"].read()
        return (gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw), o["ETag"]

    def put(self, key: str, body: bytes, etag: str | None, served: bool) -> None:
        condition = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
        extra = {"ContentEncoding": "gzip", "CacheControl": CACHE_CONTROL} if served else {}
        try:
            self.s3.put_object(Bucket=self.bucket, Key=key, Body=gzip.compress(body, mtime=0), ContentType="application/json",
                               **extra, **condition)
        except self.error as e:
            if e.response["Error"]["Code"] in ("PreconditionFailed", "ConditionalRequestConflict", "412", "409"):
                raise Conflict(key) from e
            raise


def quick_get(api: str) -> gs.Get:
    """Fewer tries than the batch's: the app is waiting (API-AI-RELAY)."""
    return lambda params: wd.http_get(params, retries=2, api=api, first_wait=2.0)


def handler(event: dict, context=None) -> dict:
    store = S3Store(os.environ["TILES_BUCKET"])
    now = datetime.now(timezone.utc)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        if event.get("remove"):
            remove(event.get("tile", ""), event.get("spot", ""), store, now.date(), stamp)
            return {"removed": True}
        return find(event.get("tile", ""), event.get("spot", ""), store, quick_get(wp.API), quick_get(wd.API), now.date(), stamp).as_dict()
    except BadRequest as e:
        return {"error": "invalid_request", "message": str(e)}
