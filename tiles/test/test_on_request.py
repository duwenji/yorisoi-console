"""on_request.py with a store in memory and a stand-in for Wikipedia's and Wikidata's APIs
(platform REQ-SPOT-REFERENCES F-26・F-29〜F-37)."""

import json
from datetime import date, timedelta

import pytest

import on_request as orq
from test_wikipedia import SHRINE

TODAY = date(2026, 12, 22)
NOW = "2026-12-22T03:00:00Z"
TILE = "xn77h"
LAT, LON = 35.7101, 139.7701
SHRINE_SPOT = {"id": "node/1", "lat": LAT, "lon": LON, "tags": {"name": "鶴岡八幡宮", "amenity": "place_of_worship", "religion": "shinto"}}
NAMELESS = {"id": "node/2", "lat": LAT, "lon": LON, "tags": {"name": "x"} | {"amenity": "bench"}}
MUNICIPAL = {"source": "municipal-heritage", "part": "summary", "text": "県指定史跡。", "title": "文化財一覧", "publisher": "鎌倉市",
             "url": "https://cat.example/dataset/1", "license": "CC-BY-4.0", "retrieved": "2026-12-13"}


class Memory:
    def __init__(self, objects=None, conflicts=0):
        self.objects = {k: (json.dumps(v, ensure_ascii=False).encode(), f'"{i}"') for i, (k, v) in enumerate((objects or {}).items())}
        self.conflicts, self.written, self.served = conflicts, 0, {}

    def get(self, key):
        return self.objects.get(key, (None, None))

    def put(self, key, body, etag, served):
        if self.conflicts:
            self.conflicts -= 1
            raise orq.Conflict(key)
        assert etag == self.objects.get(key, (None, None))[1], "written only if unchanged"
        self.written += 1
        self.served[key] = served
        self.objects[key] = (body, f'"w{self.written}"')

    def json(self, key):
        return json.loads(self.objects[key][0])


class Api:
    def __init__(self, title="鶴岡八幡宮", kinds=("Q845945",), labels=None):
        self.title, self.kinds, self.labels = title, list(kinds), labels or {"Q845945": "神社"}
        self.asked = []

    def wikipedia(self, params):
        self.asked.append(params.get("list") or params.get("prop"))
        if params.get("list") == "geosearch":
            return {"query": {"geosearch": [{"title": self.title, "lat": LAT + 0.0009, "lon": LON}]}}
        if params.get("prop") == "pageprops":
            return {"query": {"pages": [{"title": self.title, "pageprops": {"wikibase_item": "Q1"}}]}}
        if params.get("prop") == "info|pageprops":
            return {"query": {"pages": [{"title": self.title, "lastrevid": 7, "pageprops": {}}]}}
        return {"query": {"pages": [{"title": self.title, "extract": SHRINE}]}}

    def wikidata(self, params):
        self.asked.append(params["props"])
        ids = params["ids"].split("|")
        if params["props"] == "claims":
            return {"entities": {i: {"claims": {"P31": [{"mainsnak": {"datavalue": {"value": {"id": k}}}} for k in self.kinds]}} for i in ids}}
        return {"entities": {i: {"labels": {"ja": {"value": self.labels[i]}}} for i in ids}}


def store(conflicts=0, **extra):
    return Memory({f"v1/base/{TILE}.json": {"spots": [SHRINE_SPOT, NAMELESS]}, **extra}, conflicts)


def find(s, api, spot="node/1", today=TODAY):
    return orq.find(TILE, spot, s, api.wikipedia, api.wikidata, today, NOW)


def test_the_article_found_goes_in_the_served_refs_layer_after_the_other_sources_and_is_kept():
    s = store(**{f"v1/refs/{TILE}.json": {"format": "yorisoi-spot-refs", "generatedAt": "2026-12-13T00:00:00Z", "spots": {"node/1": [MUNICIPAL]}}})
    api = Api()
    answer = find(s, api)
    assert answer.status == "found" and answer.asked and [e["part"] for e in answer.refs] == ["summary", "history", "legend"]
    assert answer.refs[0]["title"] == "鶴岡八幡宮" and answer.refs[0]["license"] == "CC-BY-SA-4.0"
    tile = s.json(f"v1/refs/{TILE}.json")
    assert [e["source"] for e in tile["spots"]["node/1"]] == ["municipal-heritage", "wikipedia", "wikipedia", "wikipedia"]
    assert tile["notices"].keys() == {"CC-BY-4.0", "CC-BY-SA-4.0"} and tile["generatedAt"] == "2026-12-13T00:00:00Z"
    assert s.served == {f"v1/refs/{TILE}.json": True, f"_state/refs-on-request/{TILE}.json": False}
    kept = s.json(f"_state/refs-on-request/{TILE}.json")["spots"]["node/1"]
    assert kept == {"name": "鶴岡八幡宮", "at": "2026-12-22", "title": "鶴岡八幡宮", "meters": 100, "kinds": ["神社"], "status": "found"}

    again = Api()
    assert find(s, again).as_dict() == {"status": "found", "refs": answer.refs, "asked": False} and again.asked == []
    assert orq.found_titles({TILE: s.json(f"_state/refs-on-request/{TILE}.json")}) == {"node/1": (TILE, "鶴岡八幡宮")}


def test_a_tile_without_refs_gets_one():
    s = store()
    find(s, Api())
    tile = s.json(f"v1/refs/{TILE}.json")
    assert tile["format"] == "yorisoi-spot-refs" and tile["tile"] == TILE and tile["generatedAt"] == NOW and list(tile["spots"]) == ["node/1"]


def test_nothing_found_is_kept_90_days():
    s = store()
    api = Api(title="別の寺")
    assert find(s, api).as_dict() == {"status": "none", "refs": [], "asked": True}
    assert s.json(f"_state/refs-on-request/{TILE}.json")["spots"]["node/1"]["why"] == "no_article"
    assert f"v1/refs/{TILE}.json" not in s.objects
    later = Api()
    assert find(s, later, today=TODAY + timedelta(days=89)).asked is False and later.asked == []
    assert find(s, later, today=TODAY + timedelta(days=90)).status == "found"


def test_an_article_of_another_sort_is_refused():
    s = store()
    assert find(s, Api(kinds=["Q12280"], labels={"Q12280": "橋"})).status == "none"
    kept = s.json(f"_state/refs-on-request/{TILE}.json")["spots"]["node/1"]
    assert kept["why"] == "another_sort" and kept["title"] == "鶴岡八幡宮" and kept["kinds"] == ["橋"]


def test_a_spot_not_in_the_tile_and_a_bad_request_are_refused():
    for tile, spot in ((TILE, "node/9"), (TILE, "../x"), ("xn77", "node/1"), ("zzzzz", "node/1")):
        with pytest.raises(orq.BadRequest):
            orq.find(tile, spot, store(), Api().wikipedia, Api().wikidata, TODAY, NOW)


def test_a_write_in_between_is_read_again_and_too_many_give_up():
    s = store(conflicts=2)
    assert find(s, Api()).status == "found" and "node/1" in s.json(f"v1/refs/{TILE}.json")["spots"]
    with pytest.raises(orq.Conflict):
        find(store(conflicts=orq.TRIES), Api())


def test_a_removed_tie_leaves_the_layer_and_isn_t_made_again():
    s = store(**{f"v1/refs/{TILE}.json": {"spots": {"node/1": [MUNICIPAL]}}})
    find(s, Api())
    orq.remove(TILE, "node/1", s, TODAY, NOW)
    assert s.json(f"v1/refs/{TILE}.json")["spots"]["node/1"] == [MUNICIPAL], "the municipality's entry stays"
    kept = s.json(f"_state/refs-on-request/{TILE}.json")["spots"]["node/1"]
    assert kept["status"] == "removed" and kept["title"] == "鶴岡八幡宮"
    api = Api()
    assert find(s, api, today=TODAY + timedelta(days=400)).as_dict() == {"status": "none", "refs": [], "asked": False}
    assert orq.found_titles({TILE: s.json(f"_state/refs-on-request/{TILE}.json")}) == {}


def test_a_spot_with_only_an_article_loses_its_place_when_removed():
    s = store()
    find(s, Api())
    orq.remove(TILE, "node/1", s, TODAY, NOW)
    assert "spots" not in s.json(f"v1/refs/{TILE}.json")
