"""The candidates for the ledger's municipal rows (platform AGENT A-21, A-22).

    python ledger_candidates.py <out dir> [--prefecture 18 ...]   (BUCKET in the environment: read and write S3)

For each municipality (and each prefecture):

1. **The official site** is Wikidata's 公式ウェブサイト (P856), tied by the 全国地方公共団体コード
   (P429); of two, the Japanese one before a site in another language (`en.…`, `/en/`). No AI answers a
   URL.
2. **The machine check**: the top page opens, its title or first heading has the name, and the
   domain has a local government's shape (`*.lg.jp`, or `city.` `town.` `vill.` `pref.` …`.jp`). A row
   that passes is `ok` (確か); one that doesn't is `review` (要確認), for the operator to look at. A
   site that refuses machine reading (`robots.txt`, a 403) or can't be reached is `unreadable`.
3. **What to read**: on a checked top page, the RSS or Atom feeds (`<link rel="alternate">`, the links
   with `rss` or `.xml` in them, and on a WordPress site `feed/` after the site and its lists) that read as
   feeds. When there are none, the links whose text has 「新着」「一覧」「お知らせ」「イベント」 and no date
   (lists, not single articles), ranked by an AI by their numbers only (it never writes a URL). When the
   top page has neither (a page of doors to 「暮らし」「観光」, or a disaster's top), the same is looked for
   on the doors to the residents' pages (「暮らし」「行政」「市政」…, two at most). At most two reads a row.

The candidates go to `_state/ledger-candidates/{pp}.json`, where the operator's screen takes them
(the operator decides each row; nothing here is delivered). Run once a year, and for a prefecture
again when its rows stop passing.
"""

from __future__ import annotations

import argparse
import gzip
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.robotparser
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Callable

import events as ev
import isj

SPARQL = "https://query.wikidata.org/sparql"
QUERY = """SELECT ?item ?code ?site ?label WHERE {
  ?item wdt:P429 ?code; wdt:P856 ?site.
  FILTER NOT EXISTS { ?item wdt:P576 [] }
  OPTIONAL { ?item rdfs:label ?label. FILTER(LANG(?label) = "ja") }
}"""
ROBOTS_AGENT = "yorisoi"
LIST_WORDS = ("新着", "一覧", "お知らせ", "イベント")
# Lists that aren't for talk (platform docs/policies/web-exclusion.md「話に向かないページ」).
NOT_LIST_WORDS = ("避難", "緊急", "防災", "入札", "契約", "採用", "募集", "議会", "例規", "申請", "様式", "手続", "施設一覧", "サイトマップ", "組織")
NOT_LIST_PATHS = re.compile(r"recruit|saiyo|nyusatsu|keiyaku|kinkyu|bosai|gikai|reiki|sitemap", re.I)
DATE = re.compile(r"(\d{4}|[0-9０-９]{1,2})\s*[年月/／.]\s*[0-9０-９]{1,2}|令和\s*[0-9０-９元]+年")
MAX_READS = 2
MAX_FEED_TRIES = 4
MAX_LIST_CANDIDATES = 10
# The doors from a top page to the residents' pages, the first words first.
DOOR_WORDS = ("暮らし", "くらし", "行政", "市政", "町政", "村政", "区政", "県政", "都政", "府政", "道政", "市民", "町民", "村民", "住民", "生活", "トップ", "ホーム")
MAX_DOORS = 2
# Another language's site: its first label (after www), its first path segment, a top page named
# `index_e.html`, a multilingual or machine-translated host.
OTHER_LANGUAGE = re.compile(r"^(?:en|eng|english|e|foreign|global|multilingual|lang|zh|zh-cn|zh-tw|cn|tw|ko|kr|fr|de|es|pt|th|vi|id|ru)$", re.I)
OTHER_LANGUAGE_PAGE = re.compile(r"_(?:e|en|c|cn|k|ko|zh)$", re.I)
OTHER_LANGUAGE_HOST = re.compile(r"multilingual|transer", re.I)
SCENES = ["livelihood", "events"]
GZIP_MAGIC = bytes([0x1F, 0x8B])

Rank = Callable[[list[str]], list[int]]


@dataclass
class Read:
    url: str
    form: str  # feed | list
    title: str = ""


@dataclass
class Row:
    code: str
    name: str
    kind: str  # municipality | prefecture
    site: str | None
    wikidata: str | None
    check: str = "review"  # ok | review | unreadable
    why: list[str] = field(default_factory=list)
    reads: list[Read] = field(default_factory=list)
    title: str = ""

    def to_json(self) -> dict:
        d = asdict(self)
        d["reads"] = [asdict(r) for r in self.reads]
        return d


# ---- Wikidata ----


@dataclass
class Site:
    item: str
    url: str
    label: str


def wikidata_sites(get: ev.Get) -> dict[str, list[Site]]:
    """Each 6-digit code to its items' official sites."""
    url = f"{SPARQL}?{urllib.parse.urlencode({'query': QUERY, 'format': 'json'})}"
    r = get(url)
    if r.status != 200:
        raise IOError(f"Wikidata: HTTP {r.status}")
    out: dict[str, list[Site]] = {}
    for b in json.loads(r.body)["results"]["bindings"]:
        code = b["code"]["value"].strip()
        site = Site(b["item"]["value"].rsplit("/", 1)[-1], b["site"]["value"], b.get("label", {}).get("value", ""))
        if re.fullmatch(r"\d{6}", code) and site.url.startswith("http") and site.url not in [x.url for x in out.get(code, [])]:
            out.setdefault(code, []).append(site)
    return out


# ---- a page ----


class _Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title, self.h1, self.alternates, self.links = "", "", [], []
        self.wordpress = False
        self._in: str | None = None
        self._a: list | None = None

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        if not self.wordpress and any("/wp-content/" in v or "/wp-includes/" in v for v in a.values()):
            self.wordpress = True
        if tag in ("title", "h1") and not getattr(self, tag):
            self._in = tag
        elif tag == "link" and "alternate" in a.get("rel", "").lower() and re.search(r"(rss|atom)\+xml", a.get("type", "")):
            self.alternates.append((a.get("href", ""), a.get("title", "")))
        elif tag == "a" and a.get("href"):
            self._a = [a["href"], ""]
        elif tag == "img" and self._a is not None:
            self._a[1] += a.get("alt", "")

    def handle_endtag(self, tag):
        if tag == self._in:
            self._in = None
        if tag == "a" and self._a is not None:
            self.links.append((self._a[0], re.sub(r"\s+", " ", self._a[1]).strip()))
            self._a = None

    def handle_data(self, data):
        if self._in:
            setattr(self, self._in, (getattr(self, self._in) + data).strip())
        if self._a is not None:
            self._a[1] += data


def decode(body: bytes) -> str:
    m = re.search(rb"<meta[^>]+charset=[\"']?([A-Za-z0-9_-]+)", body[:4000], re.I)
    tried = ([m[1].decode("ascii").lower()] if m else []) + ["utf-8", "cp932", "euc_jp"]
    for enc in tried:
        try:
            return body.decode({"shift_jis": "cp932", "x-sjis": "cp932", "sjis": "cp932"}.get(enc, enc))
        except (UnicodeDecodeError, LookupError):
            continue
    return body.decode("utf-8", errors="replace")


def page(body: bytes) -> _Page:
    p = _Page()
    try:
        p.feed(decode(body))
    except Exception:  # noqa: BLE001 (a broken page gives what it gave)
        pass
    return p


def gov_domain(host: str) -> bool:
    host = host.lower().removeprefix("www.")
    return host.endswith(".lg.jp") or bool(re.match(r"^(?:[a-z0-9-]+\.)?(?:city|town|vill|pref|metro)\.[a-z0-9.-]+\.jp$", host))


def short_name(name: str) -> str:
    """「福井県今立郡池田町」 to 「池田町」, 「北海道札幌市中央区」 to 「札幌市」 (what a top page's title has)."""
    rest = re.sub(r"^(北海道|東京都|(?:京都|大阪)府|.{2,3}県)", "", name) or name
    rest = re.sub(r"^.+?郡", "", rest)
    m = re.match(r"^(.+?市)(.+区)$", rest)
    return m[1] if m else rest


def decode_xml(body: bytes) -> str:
    """An XML document's text in the encoding its declaration names."""
    m = re.match(rb"\s*<\?xml[^>]*encoding=[\"']([A-Za-z0-9_-]+)", body)
    enc = m[1].decode("ascii").lower() if m else "utf-8"
    enc = {"shift_jis": "cp932", "x-sjis": "cp932", "sjis": "cp932", "windows-31j": "cp932"}.get(enc, enc)
    try:
        return body.decode(enc)
    except (LookupError, UnicodeDecodeError):
        return body.decode("utf-8", errors="replace")


def is_feed(body: bytes) -> bool:
    try:
        root = ET.fromstring(body)
    except ValueError:
        # expat reads only single-byte declared encodings: a Shift_JIS or EUC-JP feed is read as text, its
        # declaration left out.
        try:
            root = ET.fromstring(re.sub(r"^\s*<\?xml[^>]*\?>", "", decode_xml(body)))
        except (ET.ParseError, ValueError):
            return False
    except ET.ParseError:
        return False
    tag = root.tag.rsplit("}", 1)[-1].lower()
    items = [e for e in root.iter() if e.tag.rsplit("}", 1)[-1] in ("item", "entry")]
    return tag in ("rss", "feed", "rdf") and len(items) > 0


# ---- a row ----


class Checker:
    def __init__(self, get: ev.Get, rank: Rank | None):
        self.get, self.rank = get, rank

    def robots_allow(self, url: str) -> bool:
        parts = urllib.parse.urlsplit(url)
        r = self.get(f"{parts.scheme}://{parts.netloc}/robots.txt")
        if r.status in (401, 403):
            return False
        if r.status != 200:
            return True
        rp = urllib.robotparser.RobotFileParser()
        rp.parse(decode(r.body).splitlines())
        return rp.can_fetch(ROBOTS_AGENT, url)

    def check(self, row: Row) -> Row:
        if not row.site:
            row.why.append("Wikidata に公式サイトがない")
            return row
        try:
            if not self.robots_allow(row.site):
                row.check, row.why = "unreadable", ["robots.txt が拒む"]
                return row
            r = self.get(row.site)
        except Exception as e:  # noqa: BLE001
            row.check, row.why = "unreadable", [f"接続できない: {type(e).__name__}"]
            return row
        if r.status in (401, 403, 429):
            row.check, row.why = "unreadable", [f"HTTP {r.status}"]
            return row
        if r.status != 200:
            row.why.append(f"HTTP {r.status}")
            return row
        p = page(r.body)
        row.title = (p.title or p.h1)[:60]
        short = short_name(row.name)
        if short not in p.title and short not in p.h1:
            row.why.append(f"題名・見出しに「{short}」がない")
        if not gov_domain(urllib.parse.urlsplit(row.site).hostname or ""):
            row.why.append("ドメインが自治体の形でない")
        if not row.why:
            row.check = "ok"
            row.reads = self.reads(row.site, p)
            if not row.reads:
                row.why.append("新着の RSS・一覧のページが見つからない")
        return row

    def same_site(self, base: str, href: str) -> str | None:
        url = urllib.parse.urljoin(base, html.unescape(href)).split("#")[0]
        a, b = urllib.parse.urlsplit(base), urllib.parse.urlsplit(url)
        if b.scheme not in ("http", "https"):
            return None
        strip = lambda h: (h or "").lower().removeprefix("www.")  # noqa: E731
        return url if strip(a.hostname) == strip(b.hostname) else None

    def reads(self, base: str, p: _Page, doors: bool = True) -> list[Read]:
        found = self.feeds_and_lists(base, p)
        if found or not doors:
            return found
        # A top page of doors (or a disaster's top): look one page further, on the residents' doors.
        for u in self.doors(base, p):
            try:
                r = self.get(u)
            except Exception:  # noqa: BLE001
                continue
            if r.status == 200 and (found := self.feeds_and_lists(u, page(r.body))):
                return found
        return []

    def doors(self, base: str, p: _Page) -> list[str]:
        out: list[tuple[int, str]] = []
        for href, text in p.links:
            if not text or len(text) > 40 or any(w in text for w in NOT_LIST_WORDS):
                continue
            rank = next((i for i, w in enumerate(DOOR_WORDS) if w in text), None)
            u = self.same_site(base, href)
            if rank is None or not u or u.rstrip("/") == base.rstrip("/") or NOT_LIST_PATHS.search(urllib.parse.urlsplit(u).path):
                continue
            if u not in [x[1] for x in out]:
                out.append((rank, u))
        return [u for _, u in sorted(out, key=lambda x: x[0])[:MAX_DOORS]]

    def feeds_and_lists(self, base: str, p: _Page) -> list[Read]:
        feeds: list[tuple[str, str]] = []
        for href, title in p.alternates + [(h, t) for h, t in p.links if re.search(r"rss|\.xml(\?|$)", h, re.I)]:
            if (u := self.same_site(base, href)) and u not in [f[0] for f in feeds]:
                feeds.append((u, title))
        lists = self.lists(base, p)
        if p.wordpress and not feeds:
            # WordPress gives a list's posts as a feed after `feed/`, and the site's after the root's.
            root = urllib.parse.urlunsplit(urllib.parse.urlsplit(base)[:2] + ("/", "", ""))
            for u, text in lists[:MAX_FEED_TRIES - 1] + [(root, "新着")]:
                if not urllib.parse.urlsplit(u).query and (f := u.rstrip("/") + "/feed/") not in [x[0] for x in feeds]:
                    feeds.append((f, text))
        found: list[Read] = []
        for u, title in feeds[:MAX_FEED_TRIES]:
            try:
                r = self.get(u)
            except Exception:  # noqa: BLE001
                continue
            if r.status == 200 and is_feed(r.body):
                found.append(Read(u, "feed", title[:40] or "新着"))
            if len(found) >= MAX_READS:
                break
        if found:
            # The 新着 and お知らせ feeds before the others.
            return sorted(found, key=lambda f: not any(w in f.title for w in ("新着", "お知らせ", "イベント")))
        if not lists:
            return []
        order = list(range(len(lists)))
        if self.rank and len(lists) > 1:
            try:
                ranked = [i for i in self.rank([f"{t}（{urllib.parse.urlsplit(u).path}）" for u, t in lists]) if 0 <= i < len(lists)]
                order = list(dict.fromkeys(ranked)) or order
            except Exception:  # noqa: BLE001 (unranked: the page's order)
                pass
        return [Read(lists[i][0], "list", lists[i][1][:40]) for i in order[:MAX_READS]]

    def lists(self, base: str, p: _Page) -> list[tuple[str, str]]:
        lists: list[tuple[str, str]] = []
        for href, text in p.links:
            if not text or len(text) > 30 or DATE.search(text) or not any(w in text for w in LIST_WORDS) or any(w in text for w in NOT_LIST_WORDS):
                continue
            u = self.same_site(base, href)
            if u and u.rstrip("/") != base.rstrip("/") and not NOT_LIST_PATHS.search(urllib.parse.urlsplit(u).path) and u not in [x[0] for x in lists]:
                lists.append((u, text))
        return lists[:MAX_LIST_CANDIDATES]


# ---- the AI's ranking ----

RANK_PROMPT = """次は、ある市区町村の公式サイトのトップにあるリンクの文と、括弧の中にそのパスです。暮らしの新着・お知らせ・催しの「一覧」のページへのリンクとして良いものから順に、番号だけをカンマで区切って答えてください。個々の記事・緊急情報・防災・手続き・採用・入札・議会のページは後ろにしてください。URL や説明は書かないでください。

{links}"""


def bedrock_rank(model: str, region: str = "ap-northeast-1") -> Rank:
    import boto3

    client = boto3.client("bedrock-runtime", region_name=region)

    def rank(texts: list[str]) -> list[int]:
        links = "\n".join(f"{i + 1}. {t}" for i, t in enumerate(texts))
        r = client.converse(
            modelId=model,
            messages=[{"role": "user", "content": [{"text": RANK_PROMPT.format(links=links)}]}],
            inferenceConfig={"maxTokens": 100, "temperature": 0},
        )
        answer = "".join(c.get("text", "") for c in r["output"]["message"]["content"])
        return [int(n) - 1 for n in re.findall(r"\d+", answer)]

    return rank


# ---- a run ----


def rows_of(prefecture: int, names: dict[str, str], sites: dict[str, list[Site]]) -> list[Row]:
    """
    The prefecture's own row and its municipalities' rows (the names from the representative points). The
    wards of a 政令市 are one row, the city's: its code is the one whose Wikidata label is the city's name.
    """
    pp = f"{prefecture:02d}"
    pcode = f"{pp}000" + isj.check_digit(f"{pp}000")
    pref_name = isj.PREFECTURES[prefecture - 1]
    by_label = {s.label: c for c, ss in sites.items() if c.startswith(pp) for s in ss}
    wanted: dict[str, tuple[str, str]] = {pcode: (pref_name, "prefecture")}
    for code, name in sorted(names.items()):
        m = re.match(rf"^{re.escape(pref_name)}(.+?市)(.+区)$", name)
        if m:
            code, name = by_label.get(m[1], code), pref_name + m[1]
        wanted.setdefault(code, (name, "municipality"))
    out = []
    for code, (name, kind) in wanted.items():
        found = sorted(sites.get(code, []), key=_site_order)
        row = Row(code, name, kind, found[0].url if found else None, found[0].item if found else None)
        # The sites in other languages are the same government's; two others are for the operator to choose.
        japanese = [s for s in found if not other_language(s.url)] or found
        hosts = {(urllib.parse.urlsplit(s.url).hostname or "").removeprefix("www.") for s in japanese}
        if len(hosts) > 1:
            row.why.append(f"Wikidata に公式サイトが {len(hosts)} つある")
        out.append(row)
    return out


def other_language(url: str) -> bool:
    u = urllib.parse.urlsplit(url)
    host = (u.hostname or "").lower().removeprefix("www.")
    segment = u.path.strip("/").split("/")[0]
    stem = u.path.rsplit("/", 1)[-1].rsplit(".", 1)[0]
    return bool(
        OTHER_LANGUAGE.match(host.split(".")[0]) or OTHER_LANGUAGE.match(segment)
        or OTHER_LANGUAGE_PAGE.search(stem) or OTHER_LANGUAGE_HOST.search(host)
    )


def _site_order(s: Site) -> tuple:
    """Japanese before another language, a local government's domain, then a top page, then https."""
    u = urllib.parse.urlsplit(s.url)
    return (other_language(s.url), not gov_domain(u.hostname or ""), u.path not in ("", "/"), u.scheme != "https", len(s.url))


def points_text(data: bytes) -> str:
    """A delivered points file: publish.py puts it gzipped (Content-Encoding), which S3 gives back as is."""
    return gzip.decompress(data).decode("utf-8") if data[:2] == GZIP_MAGIC else data.decode("utf-8")


def names_from_points(csv: str) -> dict[str, str]:
    names: dict[str, str] = {}
    for line in csv.splitlines()[1:]:
        f = line.split(",")
        if len(f) >= 2 and re.fullmatch(r"\d{6}", f[0]):
            names.setdefault(f[0], f[1])
    return names


def candidates(prefecture: int, rows: list[Row], checker: Checker, now: datetime, workers: int = 8) -> dict:
    def check(row: Row) -> Row:
        # One site's surprise is the operator's to look at, not the end of the run.
        try:
            return checker.check(row)
        except Exception as e:  # noqa: BLE001
            row.check, row.reads = "review", []
            row.why.append(f"確かめられなかった: {type(e).__name__}")
            return row

    with ThreadPoolExecutor(workers) as pool:
        checked = list(pool.map(check, rows))
    counts = {k: sum(1 for r in checked if r.check == k) for k in ("ok", "review", "unreadable")}
    return {
        "prefecture": f"{prefecture:02d}",
        "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "scenes": SCENES,
        "counts": counts,
        "rows": [r.to_json() for r in checked],
    }


def main(argv: list[str]) -> None:
    from make_tiles import load, save

    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--prefecture", type=int, nargs="*", default=list(range(1, 48)))
    p.add_argument("--points", default=None, help="where municipality-points/ is: a folder or s3://<bucket> (default: the BUCKET)")
    p.add_argument("--out", default=None, help="where the candidates go: a folder or s3://<bucket>/<prefix> (default: s3://BUCKET/_state/ledger-candidates)")
    p.add_argument("--model", default=os.environ.get("LEDGER_MODEL"), help="the Bedrock model that ranks the list pages (none: the page's order)")
    a = p.parse_args(argv)
    bucket = os.environ.get("BUCKET")
    points = (a.points or f"s3://{bucket}").rstrip("/")
    out = (a.out or f"s3://{bucket}/_state/ledger-candidates").rstrip("/")
    http = ev.Http()
    sites = wikidata_sites(http.get)
    checker = Checker(http.get, bedrock_rank(a.model) if a.model else None)
    now = datetime.now(timezone.utc)
    for pref in a.prefecture:
        csv = load(f"{points}/municipality-points/{pref:02d}.csv")
        if csv is None:
            print(json.dumps({"event": "ledger_candidates", "prefecture": f"{pref:02d}", "error": "no representative points"}), flush=True)
            continue
        doc = candidates(pref, rows_of(pref, names_from_points(points_text(csv)), sites), checker, now)
        save(f"{out}/{pref:02d}.json", json.dumps(doc, ensure_ascii=False).encode(), "application/json")
        print(json.dumps({"event": "ledger_candidates", "prefecture": doc["prefecture"], **doc["counts"]}), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
