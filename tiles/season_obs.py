"""The season's observations from JMA's public data (platform ADR-AGENT A-27, A-28).

An hourly Lambda (`handler`), apart from the weekly batch because the feed changes every hour:

- 季節観測 (VGSK50: 初雪・初霜・初氷) and 生物季節観測 (VGSK55: かえでの紅葉日 and the like) from the long
  feed of 防災情報 XML (`other_l.xml`), read once an hour. A telegram once fetched is never fetched
  again (JMA asks not to fetch the same file again).
- 初冠雪 from the page「初冠雪の記録等」, read once a day.

Each observation is tied to its prefecture (the telegram's office) and, for a station, to the
municipality its address is in, with the representative points this batch delivers
(`municipality-points/{pp}.csv`, A-14). The values are not changed (A-28). One file a 寒候年
(`season-obs/{season}.json`, platform docs/contracts/api/season-obs.schema.json), put where the
spot tiles are served. Only the standard library is used (boto3 is in the Lambda runtime).

    python season_obs.py <state file> <out dir>     (a run on this machine, without S3)
"""

from __future__ import annotations

import gzip
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Callable

FEED = "https://www.data.jma.go.jp/developer/xml/feed/other_l.xml"
SNOW_CAP = "https://www.data.jma.go.jp/stats/data/mdrr/fsn_cap/index.php"
UA = "yorisoi-season-obs/1 (hourly; https://github.com/duwenji/yorisoi-platform)"
ATTRIBUTION = "出典：気象庁ホームページ（防災情報 XML「季節観測」「生物季節観測」、「初冠雪の記録等」）を加工して作成"
STATE = "_state/season-obs.json"
FOLDER = "season-obs"
JST = timezone(timedelta(hours=9))
SNOW_CAP_EVERY = timedelta(hours=23)

KINDS = {"初雪": "first-snow", "初霜": "first-frost", "初氷": "first-ice"}
ATOM = "{http://www.w3.org/2005/Atom}"
NS = {
    "jmx": "http://xml.kishou.go.jp/jmaxml1/",
    "ib": "http://xml.kishou.go.jp/jmaxml1/informationBasis1/",
    "b": "http://xml.kishou.go.jp/jmaxml1/body/meteorology1/",
}
# The places the snow caps are watched from (the page's 観測地点名), to their prefecture.
STATIONS = {
    "稚内": "01", "旭川": "01", "網走": "01", "札幌": "01", "釧路": "01", "室蘭": "01", "函館": "01",
    "青森": "02", "盛岡": "03", "仙台": "04", "秋田": "05", "山形": "06", "福島": "07", "宇都宮": "09",
    "前橋": "10", "富山": "16", "金沢": "17", "甲府": "19", "長野": "20", "彦根": "25", "鳥取": "31",
    "広島": "34", "高松": "37", "松山": "38", "高知": "39", "福岡": "40", "佐賀": "41", "熊本": "43",
    "大分": "44", "宮崎": "45", "鹿児島": "46",
}

Get = Callable[[str], "Fetched"]


@dataclass
class Fetched:
    status: int
    body: bytes = b""
    last_modified: str | None = None


def http_get(url: str, last_modified: str | None = None) -> Fetched:
    req = urllib.request.Request(url, headers={"User-Agent": UA, **({"If-Modified-Since": last_modified} if last_modified else {})})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return Fetched(r.status, r.read(5_000_000), r.headers.get("Last-Modified"))
    except urllib.error.HTTPError as e:
        return Fetched(e.code)


def season_of(d: date) -> str:
    """The 寒候年: August of the year before to July."""
    return str(d.year + 1 if d.month >= 8 else d.year)


# ---- the feed and its telegrams ----


def feed_links(xml: bytes) -> list[str]:
    """The feed's 季節観測 and 生物季節観測 telegrams."""
    root = ET.fromstring(xml)
    out = []
    for e in root.iter(f"{ATOM}entry"):
        link = e.find(f"{ATOM}link")
        href = link.get("href") if link is not None else None
        if href and re.search(r"_VGSK5[05]_\d{6}\.xml$", href):
            out.append(href)
    return out


def _int(text: str | None) -> int | None:
    return int(text) if text and re.fullmatch(r"[+-]?\d+", text.strip()) else None


def telegram(xml: bytes, url: str) -> tuple[str, str, list[dict]]:
    """A telegram's (EventID, InfoType, observations). A kind not in the file's schema is left out."""
    root = ET.fromstring(xml)
    head = root.find("ib:Head", NS)
    event = (head.findtext("ib:EventID", "", NS) if head is not None else "") or url
    info_type = head.findtext("ib:InfoType", "", NS) if head is not None else ""
    m = re.search(r"_(\d{2})\d{4}\.xml$", url)
    pref = m[1] if m else None
    body = root.find("b:Body", NS)
    if body is None or not pref:
        return event, info_type, []
    addition = body.find("b:AdditionalInfo/b:ObservationAddition", NS)
    normal = _int(addition.findtext("b:DeviationFromNormal", None, NS)) if addition is not None else None
    last_year = _int(addition.findtext("b:DeviationFromLastYear", None, NS)) if addition is not None else None
    phenology = url.find("_VGSK55_") >= 0
    out = []
    for info in body.iterfind("b:MeteorologicalInfos/b:MeteorologicalInfo", NS):
        day = (info.findtext("b:DateTime", "", NS) or "")[:10]
        for item in info.iterfind("b:Item", NS):
            name = (item.findtext("b:Kind/b:Name", "", NS) or "").strip()
            kind = "phenology" if phenology else KINDS.get(name)
            station = item.find("b:Station", NS)
            place = (station.findtext("b:Name", "", NS) if station is not None else "").strip()
            if not kind or not place or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                continue
            o = {"kind": kind, "date": day, "place": place[:30], "prefecture": pref, "fromNormal": normal, "fromLastYear": last_year, "source": url}
            if phenology:
                o["name"] = name[:20]
            location = (station.findtext("b:Location", "", NS) or "").strip()
            if location:
                o["_location"] = location
            out.append(o)
    return event, info_type, out


# ---- the snow caps ----


def snow_caps(page: bytes, url: str = SNOW_CAP) -> list[dict]:
    """The mountains with their first snow cap this 寒候年 (the ones with none yet are left out)."""
    text = page.decode("utf-8", errors="replace")
    tables = re.findall(r'<table class="data">(.*?)</table>', text, re.S)
    if not tables:
        return []
    cell = lambda s: html.unescape(re.sub(r"<[^>]+>", "", s)).strip()  # noqa: E731
    station_of: dict[str, str] = {}
    for t in tables[1:]:
        for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", t, re.S):
            tds = [cell(x) for x in re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)]
            for i in range(0, len(tds) - 1, 2):
                station_of[_mountain(tds[i])] = tds[i + 1]
    out = []
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", tables[0], re.S):
        tds = [cell(x) for x in re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)]
        if len(tds) < 2:
            continue
        d = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})日", tds[1])
        name = _mountain(tds[0])
        pref = STATIONS.get(station_of.get(name, ""))
        if not d or not name or not pref:
            continue
        out.append({"kind": "snow-cap", "name": name[:20], "date": f"{d[1]}-{int(d[2]):02d}-{int(d[3]):02d}", "place": name[:30], "prefecture": pref, "fromNormal": None, "fromLastYear": None, "source": url})
    return out


def _mountain(s: str) -> str:
    """「利尻山（リシリザン）」 to 「利尻山」."""
    return re.split(r"[（(]", s, maxsplit=1)[0].strip()


# ---- the municipalities ----


class Places:
    """A station's address to its municipality's code, from the delivered representative points."""

    def __init__(self, load_points: Callable[[str], str | None]):
        self.load_points = load_points
        self.cache: dict[str, list[tuple[str, str]]] = {}

    def code(self, pref: str, location: str) -> str | None:
        if pref not in self.cache:
            names: dict[str, str] = {}
            for line in (self.load_points(pref) or "").splitlines()[1:]:
                f = line.split(",")
                if len(f) >= 2 and re.fullmatch(r"\d{6}", f[0]):
                    names.setdefault(f[1], f[0])
            self.cache[pref] = sorted(((_city(n), c) for n, c in names.items()), key=lambda x: -len(x[0]))
        for city, code in self.cache[pref]:
            # An address may leave out the 郡 (「池田町…」 for 今立郡池田町).
            if city and (location.startswith(city) or location.startswith(re.sub(r"^.+?郡", "", city))):
                return code
        return None


def _city(name: str) -> str:
    """「福井県福井市」 to 「福井市」."""
    return re.sub(r"^(北海道|東京都|(?:京都|大阪)府|.{2,3}県)", "", name)


# ---- a run ----


def run(state: dict, get: Get, places: Places, now: datetime) -> tuple[dict, dict[str, dict], list[str]]:
    """One hour's run: the new state, the season files that changed, and what went wrong."""
    errors: list[str] = []
    seen: set[str] = set(state.get("seen", []))
    obs: dict[str, dict] = dict(state.get("observations", {}))
    before = json.dumps(obs, sort_keys=True)

    feed = get(FEED, state.get("feedLastModified"))
    links: list[str] = []
    if feed.status == 200:
        links = feed_links(feed.body)
        state["feedLastModified"] = feed.last_modified
    elif feed.status != 304:
        errors.append(f"feed: HTTP {feed.status}")
    # The oldest first, so a correction comes after what it corrects.
    for url in sorted(set(links) - seen):
        r = get(url, None)
        if r.status != 200:
            errors.append(f"{url}: HTTP {r.status}")
            continue
        seen.add(url)
        try:
            event, info_type, found = telegram(r.body, url)
        except ET.ParseError as e:
            errors.append(f"{url}: {e}")
            continue
        for k in [k for k in obs if k.startswith(f"{event}|")]:
            del obs[k]  # a 訂正 or 取消 takes the place of the first telegram
        if info_type == "取消":
            continue
        for o in found:
            location = o.pop("_location", None)
            if location and (code := places.code(o["prefecture"], location)):
                o["municipality"] = code
            obs[f"{event}|{o['place']}|{o.get('name', o['kind'])}"] = o

    last = state.get("snowCapAt")
    if not last or now - datetime.fromisoformat(last) >= SNOW_CAP_EVERY:
        r = get(SNOW_CAP, None)
        if r.status == 200:
            caps = snow_caps(r.body)
            for k in [k for k in obs if k.startswith("snow-cap|")]:
                del obs[k]
            for o in caps:
                obs[f"snow-cap|{o['name']}"] = o
            state["snowCapAt"] = now.isoformat()
        else:
            errors.append(f"snow cap: HTTP {r.status}")

    # Only the links still in the feed need remembering.
    state["seen"] = sorted(seen & set(links)) if links else sorted(seen)
    state["observations"] = obs
    changed: dict[str, dict] = {}
    if json.dumps(obs, sort_keys=True) != before or not state.get("written"):
        seasons = {season_of(date.fromisoformat(o["date"])) for o in obs.values()} | {season_of(now.astimezone(JST).date())}
        for s in sorted(seasons):
            changed[s] = season_file(s, obs.values(), now)
        state["written"] = True
    return state, changed, errors


def season_file(season: str, obs, now: datetime) -> dict:
    rows = sorted((o for o in obs if season_of(date.fromisoformat(o["date"])) == season), key=lambda o: (o["date"], o["prefecture"], o["place"], o.get("name", "")))
    return {"season": season, "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "attribution": ATTRIBUTION, "observations": rows}


def handler(event=None, context=None) -> dict:  # noqa: ARG001
    import boto3
    from botocore.exceptions import ClientError

    bucket = os.environ["BUCKET"]
    s3 = boto3.client("s3")

    def load(key: str) -> bytes | None:
        try:
            body = s3.get_object(Bucket=bucket, Key=key)
            data = body["Body"].read()
            return gzip.decompress(data) if body.get("ContentEncoding") == "gzip" else data
        except ClientError as e:
            if e.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None
            raise

    state = json.loads(load(STATE) or b"{}")
    places = Places(lambda pref: (b := load(f"municipality-points/{pref}.csv")) and b.decode("utf-8"))
    state, changed, errors = run(state, http_get, places, datetime.now(timezone.utc))
    for season, doc in changed.items():
        s3.put_object(
            Bucket=bucket, Key=f"{FOLDER}/{season}.json", Body=gzip.compress(json.dumps(doc, ensure_ascii=False).encode(), mtime=0),
            ContentType="application/json", ContentEncoding="gzip", CacheControl="public, max-age=600",
        )
    s3.put_object(Bucket=bucket, Key=STATE, Body=json.dumps(state, ensure_ascii=False).encode(), ContentType="application/json")
    if changed and (distribution := os.environ.get("DISTRIBUTION_ID")):
        boto3.client("cloudfront").create_invalidation(
            DistributionId=distribution,
            InvalidationBatch={"Paths": {"Quantity": 1, "Items": [f"/{FOLDER}/*"]}, "CallerReference": str(time.time())},
        )
    report = {"event": "season_obs", "changed": sorted(changed), "observations": len(state["observations"]), "errors": errors[:10]}
    print(json.dumps(report, ensure_ascii=False), flush=True)
    if errors and not changed and len(errors) >= 3:
        raise RuntimeError("; ".join(errors[:3]))
    return report


if __name__ == "__main__":
    from pathlib import Path

    state_file, out = Path(sys.argv[1]), Path(sys.argv[2])
    st = json.loads(state_file.read_text(encoding="utf-8")) if state_file.is_file() else {}
    points = lambda pref: (p := out / "municipality-points" / f"{pref}.csv").is_file() and p.read_text(encoding="utf-8") or None  # noqa: E731
    st, ch, errs = run(st, http_get, Places(points), datetime.now(timezone.utc))
    state_file.write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")
    for s, d in ch.items():
        (out / FOLDER).mkdir(parents=True, exist_ok=True)
        (out / FOLDER / f"{s}.json").write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"changed": sorted(ch), "observations": len(st["observations"]), "errors": errs}, ensure_ascii=False))
