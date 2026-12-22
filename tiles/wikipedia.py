"""The Japanese Wikipedia's text for the spots and the towns, rivers and roads (platform REQ-SPOT-REFERENCES
F-1〜F-5, REQ-RICH-TALK F-1〜F-6, API-SPOT-TILES「参考の文章の層」).

`Fetcher.refresh` brings the kept articles up to date: it asks for each title's latest revision
(`prop=info`, 50 at a time, with whether it is a disambiguation page), and fetches the whole text
(`prop=extracts&explaintext`, one article a request) only of the articles that changed or are new.
From the text it cuts the lead (`summary`), the history sections (`history`) and the legends
(`legend`). Only so many whole texts are fetched a run (`MAX_FULL`); the rest get their lead,
twenty a request, and their sections in a later week.

What is kept (`State`) goes in the bucket under `_state/`. When more than a tenth of the titles
can't be checked, the previous week's articles are kept as they were and the operator is told (F-5).
"""

from __future__ import annotations

import gzip
import json
import re
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable

import wikidata as wd

API = "https://ja.wikipedia.org/w/api.php"
BATCH = 50
LEADS = 20
MAX_FULL = 12_000
MAX_FAILED = 0.1
MIN_CHARS = 30
LIMITS = {"summary": 400, "history": 600, "legend": 400}

# The headings a part is cut from (REQ-RICH-TALK F-1・F-2・F-6). A town's history starts with where its name comes from.
HISTORY = ("歴史", "沿革", "由緒", "由来", "縁起", "概要")
AREA_HISTORY = ("地名の由来", "由来", "歴史", "沿革")
LEGEND = ("伝承", "伝説", "逸話")
# Headings never used, even when they have a word above (「歴史的建造物の一覧」, 「由来の文献」).
NOT_USED = ("脚注", "注釈", "出典", "参考文献", "関連項目", "外部リンク", "一覧", "年表", "交通", "アクセス", "所在地", "周辺", "画像")

Get = Callable[[dict], dict]


def http_get(params: dict) -> dict:
    return wd.http_get(params, api=API)


def url_of(title: str) -> str:
    return "https://ja.wikipedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_"), safe="")


# ---- the text ----

READING_EN = re.compile(r"[（(]\s*[ぁ-ゖァ-ヺー・゠\s]+[、,]\s*(?:英語|英|英称|英名)\s*[:：][^（()）]*[)）]")
READING = re.compile(r"[（(]\s*[ぁ-ゖァ-ヺー・゠\sA-Za-zĀ-ſ'\-,、]+\s*[)）]")
FOOTNOTE = re.compile(r"\[(?:注\s*)?[0-9０-９]+\]|\[要出典[^\]]*\]")
URL = re.compile(r"https?://\S+|www\.\S+")
MAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
COORDS = re.compile(r"^\s*[北南]緯\s*[0-9.]+度(?:\s*[0-9.]+分)?(?:\s*[0-9.]+秒)?\s*[東西]経\s*[0-9.]+度(?:\s*[0-9.]+分)?(?:\s*[0-9.]+秒)?\s*", re.M)
PHONE = re.compile(r"0\d{1,4}[-‐－(（]\d{1,4}[-‐－)）]\d{3,4}")
HEADING = re.compile(r"^(={2,6})\s*(.+?)\s*\1\s*$")
YEAR_LINE = re.compile(r"^\s*(?:[0-9０-９]{3,4}|[明大昭平令慶元天永正寛延宝文][^\s]{0,3}?[0-9０-９元]{1,2})年")


def clean(text: str) -> str:
    """The text without readings (with an English name after them or not), footnote marks, the coordinates a lead may start with, addresses to reach anyone, or line breaks (F-3)."""
    text = READING_EN.sub("", text)
    text = READING.sub("", text)
    text = COORDS.sub("", text)
    text = FOOTNOTE.sub("", text)
    text = URL.sub("", text)
    text = MAIL.sub("", text)
    text = PHONE.sub("", text)
    text = re.sub(r"\s*\n\s*", "", text)
    return re.sub(r"[ \t　]+", " ", text).strip()


def cut(text: str, limit: int) -> str | None:
    """[text] up to the last sentence's end within [limit] characters; None when that is under 30 (F-3)."""
    if len(text) <= limit and text.endswith("。"):
        out = text
    else:
        end = text.rfind("。", 0, limit)
        out = text[: end + 1] if end >= 0 else ""
    return out if len(out) >= MIN_CHARS else None


def sections(extract: str) -> tuple[str, list[tuple[int, str, str]]]:
    """The lead and the sections (level, heading, own text) of an `explaintext` extract with `exsectionformat=wiki`."""
    lead: list[str] = []
    found: list[tuple[int, str, list[str]]] = []
    for line in extract.split("\n"):
        m = HEADING.match(line.strip())
        if m:
            found.append((len(m.group(1)), m.group(2), []))
        elif found:
            found[-1][2].append(line)
        else:
            lead.append(line)
    return "\n".join(lead), [(level, heading, "\n".join(body)) for level, heading, body in found]


def listy(text: str) -> bool:
    """Whether a section is only a list or a table of years (F-3): no sentence, or mostly short lines starting with a year."""
    lines = [l for l in text.split("\n") if l.strip()]
    if not lines or "。" not in text:
        return True
    years = sum(1 for l in lines if YEAR_LINE.match(l) and len(l) < 80)
    return years * 2 > len(lines)


def part(found: list[tuple[int, str, str]], words: tuple[str, ...]) -> str | None:
    """The first section (with its child sections) whose heading has one of [words], in their order, as one text."""
    for word in words:
        for i, (level, heading, body) in enumerate(found):
            if word not in heading or any(n in heading for n in NOT_USED):
                continue
            texts = [body]
            for child_level, child_heading, child_body in found[i + 1 :]:
                if child_level <= level:
                    break
                if not any(n in child_heading for n in NOT_USED):
                    texts.append(child_body)
            text = "\n".join(t for t in texts if t.strip())
            if not listy(text):
                return text
    return None


def overlaps(text: str, lead: str) -> bool:
    """Whether more than eight tenths of [text]'s sentences are in [lead] already (F-3)."""
    sentences = [s for s in re.split(r"(?<=。)", text) if s.strip()]
    if not sentences:
        return True
    inside = sum(len(s) for s in sentences if s.strip() in lead)
    return inside > 0.8 * sum(len(s) for s in sentences)


def parts(extract: str, area: bool = False) -> dict[str, str]:
    """The article's `summary`, `history` and, for a spot, `legend`, cleaned and cut (F-2・F-6)."""
    lead, found = sections(extract)
    out: dict[str, str] = {}
    summary = cut(clean(lead), LIMITS["summary"])
    if summary:
        out["summary"] = summary
    history = part(found, AREA_HISTORY if area else HISTORY)
    if history and (text := cut(clean(history), LIMITS["history"])) and not overlaps(text, summary or ""):
        out["history"] = text
    if not area:
        legend = part(found, LEGEND)
        if legend and (text := cut(clean(legend), LIMITS["legend"])):
            out["legend"] = text
    return out


# ---- what is kept ----


@dataclass
class State:
    """The articles as last fetched, by title: `rev`, `full` (whether the sections were read), `retrieved` and the parts."""

    articles: dict[str, dict] = field(default_factory=dict)

    def to_json(self) -> bytes:
        return gzip.compress(json.dumps({"articles": self.articles}, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)

    @staticmethod
    def from_json(data: bytes | None) -> "State":
        if not data:
            return State()
        return State(json.loads(gzip.decompress(data)).get("articles", {}))


@dataclass
class Report:
    titles: int = 0
    checked: int = 0
    disambiguation: int = 0
    full: int = 0
    leads: int = 0
    pending: int = 0
    failed: int = 0
    stale: bool = False

    def as_dict(self) -> dict:
        return dict(self.__dict__)


class Fetcher:
    def __init__(self, get: Get = http_get, now: Callable[[], datetime] = lambda: datetime.now(timezone.utc), max_full: int = MAX_FULL):
        self.get = get
        self.now = now
        self.max_full = max_full

    def refresh(self, titles: dict[str, bool], old: State) -> tuple[State, Report]:
        """[titles]: each article's title, and whether it is a town's, river's or road's (an area: no legend)."""
        names = sorted(titles)
        report = Report(titles=len(names))
        latest: dict[str, dict] = {}
        failed: set[str] = set()
        for chunk in [names[i : i + BATCH] for i in range(0, len(names), BATCH)]:
            try:
                latest.update(self.revisions(chunk))
            except Exception:  # noqa: BLE001
                failed.update(chunk)
        report.checked = len(latest)
        if names and len(failed) > len(names) * MAX_FAILED:
            report.failed, report.stale = len(failed), True
            return old, report

        today = self.now().date().isoformat()
        articles: dict[str, dict] = {}
        wanted: list[str] = []
        for t in names:
            info = latest.get(t)
            if info is None:
                if t in old.articles and t in failed:
                    articles[t] = old.articles[t]
                continue
            if info["disambiguation"]:
                report.disambiguation += 1
                continue
            kept = old.articles.get(t)
            if kept and kept.get("rev") == info["rev"] and kept.get("full"):
                articles[t] = kept
            else:
                wanted.append(t)
        # New and changed articles first, then the ones whose sections weren't read yet.
        wanted.sort(key=lambda t: (t in old.articles, t))
        full, rest = wanted[: self.max_full], wanted[self.max_full :]
        for t in full:
            try:
                extract = self.extract(latest[t]["title"])
            except Exception:  # noqa: BLE001
                failed.add(t)
                if t in old.articles:
                    articles[t] = old.articles[t]
                continue
            articles[t] = {"rev": latest[t]["rev"], "full": True, "title": latest[t]["title"], "retrieved": today, "parts": parts(extract, titles[t])}
            report.full += 1
        for chunk in [rest[i : i + LEADS] for i in range(0, len(rest), LEADS)]:
            try:
                leads = self.leads([latest[t]["title"] for t in chunk])
            except Exception:  # noqa: BLE001
                failed.update(chunk)
                articles.update({t: old.articles[t] for t in chunk if t in old.articles})
                continue
            for t in chunk:
                kept = old.articles.get(t)
                if kept and kept.get("rev") == latest[t]["rev"]:
                    articles[t] = kept  # the same lead; its sections wait their turn
                    continue
                lead = leads.get(latest[t]["title"], "")
                summary = cut(clean(lead), LIMITS["summary"])
                articles[t] = {"rev": latest[t]["rev"], "full": False, "title": latest[t]["title"], "retrieved": today, "parts": {"summary": summary} if summary else {}}
                report.leads += 1
        report.pending = len(rest)
        report.failed = len(failed)
        return State(articles), report

    def revisions(self, titles: list[str]) -> dict[str, dict]:
        """Each title's latest revision, the title it ends at, and whether that is a disambiguation page; absent when gone.
        A redirect to a section (another subject in a larger article) isn't followed (F-2)."""
        body = self.get({"action": "query", "prop": "info|pageprops", "ppprop": "disambiguation", "titles": "|".join(titles), "redirects": "1"})
        query = body.get("query", {})
        normalized = {n["from"]: n["to"] for n in query.get("normalized", [])}
        redirects = {r["from"]: r for r in query.get("redirects", [])}
        pages = {p["title"]: p for p in query.get("pages", []) if not p.get("missing") and not p.get("invalid")}
        out = {}
        for t in titles:
            name = normalized.get(t, t)
            r = redirects.get(name)
            if r is not None:
                if r.get("tofragment"):
                    continue
                name = r["to"]
            p = pages.get(name)
            if p is None:
                continue
            out[t] = {"title": name, "rev": p.get("lastrevid"), "disambiguation": "disambiguation" in p.get("pageprops", {})}
        return out

    def extract(self, title: str) -> str:
        body = self.get({"action": "query", "prop": "extracts", "explaintext": "1", "exsectionformat": "wiki", "titles": title})
        pages = body.get("query", {}).get("pages", [])
        return pages[0].get("extract", "") if pages else ""

    def leads(self, titles: list[str]) -> dict[str, str]:
        body = self.get({"action": "query", "prop": "extracts", "explaintext": "1", "exintro": "1", "exlimit": str(LEADS), "titles": "|".join(titles)})
        return {p["title"]: p.get("extract", "") for p in body.get("query", {}).get("pages", [])}


def refs(article: dict | None, parts_wanted: tuple[str, ...]) -> list[dict]:
    """The `refs` entries of a kept article (API-SPOT-TILES「参考の文章の層」), in the order of [parts_wanted]."""
    if not article:
        return []
    title = article["title"]
    return [
        {"source": "wikipedia", "part": p, "text": article["parts"][p], "title": title, "publisher": "Wikipedia",
         "url": url_of(title), "license": "CC-BY-SA-4.0", "retrieved": article["retrieved"]}
        for p in parts_wanted if article["parts"].get(p)
    ]
