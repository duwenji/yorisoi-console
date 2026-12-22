"""The Wikidata values of the spots in the tiles (platform REQ-WIKIDATA, API-SPOT-TILES「Wikidata の値」).

`Fetcher.refresh` brings the kept items up to date: it asks for each item's latest revision
(`prop=info`, 50 at a time) and fetches with `wbgetentities` only the items that changed or are
new (F-7a), then the Japanese labels of the items their values point to. `values` turns a kept
item into the tile's `wikidata` for one spot, after the checks of D-6 (the item is near the spot
and is a place).

What is kept (`State`) goes in the bucket under `_state/`, which the CDN doesn't serve. When more
than a tenth of the items can't be fetched, the previous week's items are kept as they are and
the batch tells the operator (F-8).
"""

from __future__ import annotations

import gzip
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable

API = "https://www.wikidata.org/w/api.php"
USER_AGENT = "yorisoi-spot-tiles/1 (weekly batch; https://github.com/duwenji/yorisoi-platform)"
BATCH = 50
MAX_WAIT = 60.0
MAX_FAILED = 0.1
LABELS_EVERY = timedelta(days=28)
MAX_DISTANCE_M = 2000.0
MAX_KINDS = 3
ID = re.compile(r"Q[1-9][0-9]*")

# The properties a spot's values come from; only these claims are kept.
P_KINDS, P_HERITAGE, P_ARCHITECTS, P_FOUNDERS = "P31", "P1435", "P84", "P112"
P_INCEPTION, P_IMAGE, P_WEBSITE, P_READING, P_COORDS = "P571", "P18", "P856", "P1814", "P625"
LABELLED = (P_KINDS, P_HERITAGE, P_ARCHITECTS, P_FOUNDERS)
KEPT = LABELLED + (P_INCEPTION, P_IMAGE, P_WEBSITE, P_READING, P_COORDS)

# Kinds that aren't a place (D-6, F-9): an item that is only these is linked to the spot by mistake
# (a temple tagged with its founder, a building with its owner, a park with its city).
NOT_PLACES = frozenset({
    "Q5",  # human
    "Q8436", "Q13417114",  # family, noble family
    "Q43229", "Q4830453", "Q783794", "Q891723", "Q6881511",  # organization, business, company, public company, enterprise
    "Q515", "Q50337", "Q494721", "Q1137833", "Q1059478", "Q4174776", "Q137773", "Q5327704",  # city, prefecture, city/core city/town/village/ward/special ward of Japan
    "Q4167410", "Q13406463",  # Wikimedia disambiguation page, list article
})

Get = Callable[[dict], dict]


def wikidata_id(tags: dict) -> str | None:
    """The item of an OSM `wikidata` tag, when it names one item."""
    v = tags.get("wikidata", "").strip()
    return v if ID.fullmatch(v) else None


# ---- talking to the API ----


#: Errors that pass in a while: the search's servers too busy for now.
BUSY = {"cirrussearch-too-busy-error"}


def http_get(params: dict, retries: int = 8, api: str = API, first_wait: float = 5.0) -> dict:
    """One API request: in series, with `maxlag` and gzip, waiting and trying again when told to (F-7).

    The databases' lag rises for a while now and then; each wait doubles up to a minute, so one
    request gives up after about five minutes. [api] is Wikidata's, or Wikipedia's (platform REQ-SPOT-REFERENCES F-4). Wikidata's `maxlag` also counts the query service's
    lag, which holds back bots that edit; these requests only read and add nothing for the query
    service to catch up on, so on that lag the request is sent again without `maxlag`. Wikipedia's search
    answering that it is too busy (`cirrussearch-too-busy-error`) is waited for the same way. [first_wait]
    is the first wait: shorter where an app is waiting (platform API-AI-RELAY `/v1/refs`).
    """
    maxlag: dict = {"maxlag": "5"}
    wait = first_wait
    for attempt in range(retries):
        query = urllib.parse.urlencode({**params, "format": "json", "formatversion": "2", **maxlag})
        request = urllib.request.Request(f"{api}?{query}", headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"})
        try:
            with urllib.request.urlopen(request, timeout=60) as r:
                raw = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                retry_after = r.headers.get("Retry-After")
            body = json.loads(raw)
            error = body.get("error", {})
            if error.get("code") == "maxlag":
                if error.get("type") == "wikibase-queryservice":
                    maxlag = {}
                    continue
                print(json.dumps({"event": "wiki_lag", "api": api, "lag": error.get("lag"), "wait": wait}), flush=True)
                time.sleep(max(float(retry_after or 0), wait))
                wait = min(wait * 2, MAX_WAIT)
                continue
            if error.get("code") in BUSY and attempt < retries - 1:
                print(json.dumps({"event": "wiki_busy", "api": api, "wait": wait}), flush=True)
                time.sleep(wait)
                wait = min(wait * 2, MAX_WAIT)
                continue
            if "error" in body:
                raise IOError(f"{api}: {body['error'].get('code')}")
            return body
        except urllib.error.HTTPError as e:
            if e.code not in (429, 500, 502, 503, 504) or attempt == retries - 1:
                raise
            time.sleep(max(float(e.headers.get("Retry-After") or 0), wait))
            wait = min(wait * 2, MAX_WAIT)
        except (urllib.error.URLError, TimeoutError):
            if attempt == retries - 1:
                raise
            time.sleep(wait)
            wait = min(wait * 2, MAX_WAIT)
    raise IOError(f"{api}: still lagging")


# ---- what is kept ----


@dataclass
class State:
    """The items as last fetched (by the id in the OSM tag), and the labels of what they point to."""

    items: dict[str, dict] = field(default_factory=dict)
    labels: dict[str, str] = field(default_factory=dict)
    labels_at: str | None = None

    def to_json(self) -> bytes:
        body = {"items": self.items, "labels": self.labels, "labelsAt": self.labels_at}
        return gzip.compress(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)

    @staticmethod
    def from_json(data: bytes | None) -> "State":
        if not data:
            return State()
        body = json.loads(gzip.decompress(data))
        return State(body.get("items", {}), body.get("labels", {}), body.get("labelsAt"))


def compact(entity: dict) -> dict:
    """The parts of a `wbgetentities` entity the values come from."""
    claims = {}
    for p in KEPT:
        kept = []
        for c in entity.get("claims", {}).get(p, []):
            snak = c.get("mainsnak", {})
            if c.get("rank") == "deprecated" or snak.get("snaktype") != "value":
                continue
            kept.append({"rank": c.get("rank", "normal"), "value": snak.get("datavalue", {}).get("value")})
        if kept:
            claims[p] = kept
    return {
        "id": entity["id"],
        "rev": entity.get("lastrevid"),
        "label": entity.get("labels", {}).get("ja", {}).get("value"),
        "description": entity.get("descriptions", {}).get("ja", {}).get("value"),
        "jawiki": entity.get("sitelinks", {}).get("jawiki", {}).get("title"),
        "claims": claims,
    }


@dataclass
class Report:
    items: int = 0
    checked: int = 0
    fetched: int = 0
    failed: int = 0
    removed: int = 0
    labels_fetched: int = 0
    stale: bool = False

    def as_dict(self) -> dict:
        return dict(self.__dict__)


class Fetcher:
    def __init__(self, get: Get = http_get, now: Callable[[], datetime] = lambda: datetime.now(timezone.utc)):
        self.get = get
        self.now = now

    def refresh(self, ids: set[str], old: State) -> tuple[State, Report]:
        ids = sorted(ids)
        report = Report(items=len(ids))
        latest: dict[str, int | None] = {}
        failed: set[str] = set()
        for chunk in chunks(ids):
            try:
                latest.update(self.revisions(chunk))
            except Exception:
                failed.update(chunk)
        report.checked = len(latest)

        # New items, items whose revision changed, and items that now redirect elsewhere.
        stale = [i for i in latest if latest[i] is not None and (i not in old.items or old.items[i].get("rev") != latest[i])]
        fresh: dict[str, dict] = {}
        for chunk in chunks(stale):
            try:
                fresh.update(self.entities(chunk))
            except Exception:
                failed.update(chunk)
        report.fetched = len(fresh)
        report.failed = len(failed)

        if ids and len(failed) > len(ids) * MAX_FAILED:
            # F-8: too much is missing to trust this week; keep last week's items as they were.
            report.stale = True
            return old, report

        items: dict[str, dict] = {}
        for i in ids:
            if i in fresh:
                items[i] = fresh[i]
            elif latest.get(i, 0) is None:
                continue  # deleted on Wikidata
            elif i in old.items:
                items[i] = old.items[i]  # unchanged, or not fetched this week
        report.removed = len(set(old.items) - set(items))

        labels, labels_at, report.labels_fetched = self.refresh_labels(items, old)
        return State(items, labels, labels_at), report

    def revisions(self, ids: list[str]) -> dict[str, int | None]:
        """Each item's latest revision; None when it is gone. Redirected ids get their target's revision."""
        body = self.get({"action": "query", "prop": "info", "titles": "|".join(ids), "redirects": "1"})
        query = body.get("query", {})
        to = {r["from"]: r["to"] for r in query.get("redirects", [])}
        rev = {p["title"]: (None if p.get("missing") else p.get("lastrevid")) for p in query.get("pages", [])}
        return {i: rev.get(to.get(i, i)) for i in ids if to.get(i, i) in rev}

    def entities(self, ids: list[str]) -> dict[str, dict]:
        body = self.get({
            "action": "wbgetentities", "ids": "|".join(ids), "props": "info|labels|descriptions|claims|sitelinks",
            "languages": "ja", "sitefilter": "jawiki",
        })
        out = {}
        for key, e in body.get("entities", {}).items():
            if "missing" in e:
                continue
            asked = e.get("redirects", {}).get("from") or key
            out[asked] = compact(e)
        return out

    def refresh_labels(self, items: dict[str, dict], old: State) -> tuple[dict[str, str], str | None, int]:
        wanted = {v["id"] for it in items.values() for p in LABELLED for c in it["claims"].get(p, []) if isinstance(v := c["value"], dict) and "id" in v}
        now = self.now()
        renew = old.labels_at is None or now - datetime.fromisoformat(old.labels_at) >= LABELS_EVERY
        labels = {} if renew else {k: v for k, v in old.labels.items() if k in wanted}
        ask = sorted(wanted - set(labels)) if not renew else sorted(wanted)
        fetched = 0
        for chunk in chunks(ask):
            try:
                body = self.get({"action": "wbgetentities", "ids": "|".join(chunk), "props": "labels", "languages": "ja"})
            except Exception:
                # Keep what was known; values without a label are left out.
                labels.update({k: old.labels[k] for k in chunk if k in old.labels})
                continue
            for key, e in body.get("entities", {}).items():
                asked = e.get("redirects", {}).get("from") or key
                labels[asked] = e.get("labels", {}).get("ja", {}).get("value", "")
                fetched += 1
        labels_at = now.isoformat() if renew else old.labels_at
        return labels, labels_at, fetched


def chunks(ids: list[str]) -> list[list[str]]:
    return [ids[i : i + BATCH] for i in range(0, len(ids), BATCH)]


# ---- an item's values for one spot ----


def chosen(claims: list[dict]) -> list[dict]:
    """The preferred values when there are any, else the normal ones (F-3)."""
    preferred = [c for c in claims if c["rank"] == "preferred"]
    return preferred or [c for c in claims if c["rank"] == "normal"]


def inception(value: dict) -> str | None:
    """A Wikidata time as OSM's `start_date` writes it (API-SPOT-TILES「Wikidata の値」)."""
    m = re.fullmatch(r"([+-])(\d+)-(\d\d)-(\d\d)T.*", value.get("time", ""))
    if not m or m.group(1) == "-":
        return None
    year, month, day = int(m.group(2)), m.group(3), m.group(4)
    precision = value.get("precision")
    if year < 100 or year > 9999:
        return None
    if precision == 11 and day != "00":
        return f"{year}-{month}-{day}"
    if precision == 10 and month != "00":
        return f"{year}-{month}"
    if precision == 9:
        return str(year)
    if precision == 8:
        return f"{year // 10 * 10}年代"
    if precision == 7:
        return f"C{(year - 1) // 100 + 1}"
    return None


def distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * 111_320.0, (a[1] - b[1]) * 111_320.0 * k)


def near(item: dict, box: tuple[float, float, float, float]) -> bool:
    """Whether the item's place is within 2 km of the spot (its box, for an outline); true when it has none."""
    coords = [c["value"] for c in chosen(item["claims"].get(P_COORDS, [])) if isinstance(c["value"], dict)]
    if not coords:
        return True
    south, west, north, east = box
    for c in coords:
        lat, lon = c.get("latitude"), c.get("longitude")
        if lat is None or lon is None:
            continue
        nearest = (min(max(lat, south), north), min(max(lon, west), east))
        if distance_m((lat, lon), nearest) <= MAX_DISTANCE_M:
            return True
    return False


def is_place(item: dict) -> bool:
    kinds = {c["value"]["id"] for c in item["claims"].get(P_KINDS, []) if isinstance(c["value"], dict) and "id" in c["value"]}
    return not kinds or not kinds <= NOT_PLACES


def values(item: dict | None, labels: dict[str, str], box: tuple[float, float, float, float]) -> dict | None:
    """The tile's `wikidata` for a spot (south, west, north, east of its box), or None (F-1〜F-4, D-6)."""
    if item is None or not is_place(item) or not near(item, box):
        return None
    claims = item["claims"]

    def named(p: str, limit: int | None = None) -> list[str]:
        out: list[str] = []
        for c in chosen(claims.get(p, [])):
            v = c["value"]
            label = labels.get(v["id"], "").strip() if isinstance(v, dict) and "id" in v else ""
            if label and label not in out:
                out.append(label)
        return out[:limit] if limit else out

    def first_text(p: str) -> str | None:
        for c in chosen(claims.get(p, [])):
            if isinstance(c["value"], str) and c["value"].strip():
                return c["value"].strip()
        return None

    out: dict = {"id": item["id"]}
    for key, value in (
        ("description", (item.get("description") or "").strip() or None),
        ("reading", first_text(P_READING)),
        ("kinds", named(P_KINDS, MAX_KINDS)),
        ("inception", next((s for c in chosen(claims.get(P_INCEPTION, [])) if isinstance(c["value"], dict) and (s := inception(c["value"]))), None)),
        ("heritage", named(P_HERITAGE)),
        ("architects", named(P_ARCHITECTS)),
        ("founders", named(P_FOUNDERS)),
        ("jawiki", (item.get("jawiki") or "").strip() or None),
        ("image", first_text(P_IMAGE)),
        ("website", w if (w := first_text(P_WEBSITE)) and re.match(r"https?://", w) else None),
    ):
        if value:
            out[key] = value
    return out if len(out) > 1 else None
