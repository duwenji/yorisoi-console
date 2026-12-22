"""wikidata.py with a stand-in for the Wikidata API (platform REQ-WIKIDATA)."""

import json
from datetime import datetime, timedelta, timezone

import wikidata as wd

NOW = datetime(2026, 11, 18, tzinfo=timezone.utc)
SPOT = (35.319, 139.5506, 35.319, 139.5506)


def claim(value, rank="normal"):
    return {"rank": rank, "mainsnak": {"snaktype": "value", "datavalue": {"value": value}}}


def item(i, rev=1, **claims):
    return {
        "id": i, "lastrevid": rev,
        "labels": {"ja": {"value": "鶴岡八幡宮"}}, "descriptions": {"ja": {"value": "神奈川県鎌倉市にある神社"}},
        "sitelinks": {"jawiki": {"title": "鶴岡八幡宮"}},
        "claims": {p: [claim(v) if not isinstance(v, dict) or "rank" not in v else v for v in vs] for p, vs in claims.items()},
    }


class Api:
    """Answers `prop=info` from [revs] and `wbgetentities` from [entities]; records what was asked."""

    def __init__(self, revs, entities, labels=None, failing=()):
        self.revs, self.entities, self.labels, self.failing = revs, entities, labels or {}, set(failing)
        self.asked: list[tuple[str, list[str]]] = []

    def __call__(self, params):
        ids = params.get("titles", params.get("ids", "")).split("|")
        what = "info" if params["action"] == "query" else "labels" if params["props"] == "labels" else "entities"
        self.asked.append((what, ids))
        if self.failing & set(ids):
            raise IOError("down")
        if what == "info":
            return {"query": {"pages": [{"title": i, "lastrevid": self.revs[i]} if i in self.revs else {"title": i, "missing": True} for i in ids]}}
        if what == "labels":
            return {"entities": {i: {"id": i, "labels": {"ja": {"value": self.labels[i]}} if i in self.labels else {}} for i in ids}}
        return {"entities": {i: self.entities[i] for i in ids if i in self.entities}}


def fetch(api, ids, old=None, now=NOW):
    return wd.Fetcher(api, lambda: now).refresh(set(ids), old or wd.State())


def test_only_new_and_changed_items_are_fetched():
    a = item("Q1", rev=10, P31=[{"id": "Q845945"}])
    api = Api({"Q1": 10, "Q2": 20}, {"Q1": a, "Q2": item("Q2", rev=20)}, {"Q845945": "神社"})
    state, report = fetch(api, ["Q1", "Q2"])
    assert set(state.items) == {"Q1", "Q2"} and report.fetched == 2
    assert state.labels == {"Q845945": "神社"}

    api = Api({"Q1": 10, "Q2": 21}, {"Q1": a, "Q2": item("Q2", rev=21)}, {"Q845945": "神社"})
    state, report = fetch(api, ["Q1", "Q2"], state, NOW + timedelta(days=7))
    assert [ids for what, ids in api.asked if what == "entities"] == [["Q2"]]
    assert state.items["Q2"]["rev"] == 21 and report.fetched == 1
    # The labels are kept for four weeks, then all asked again.
    assert not [1 for what, _ in api.asked if what == "labels"]
    fetch(api, ["Q1", "Q2"], state, NOW + timedelta(days=28))
    assert [ids for what, ids in api.asked if what == "labels"] == [["Q845945"]]


def test_items_deleted_or_no_longer_tagged_are_dropped():
    api = Api({"Q1": 1, "Q2": 1}, {"Q1": item("Q1"), "Q2": item("Q2")})
    state, _ = fetch(api, ["Q1", "Q2"])
    api = Api({"Q1": 1}, {})
    state, report = fetch(api, ["Q1", "Q3"], state)
    assert set(state.items) == {"Q1"} and report.removed == 1


def test_a_few_failures_keep_those_items_as_they_were():
    ids = [f"Q{i}" for i in range(1, 101)]
    api = Api({i: 1 for i in ids}, {i: item(i) for i in ids})
    state, _ = fetch(api, ids)
    api = Api({i: 2 for i in ids}, {i: item(i, rev=2) for i in ids}, failing={"Q1"})
    new, report = fetch(api, ids, state)
    # Q1 failed with the 49 others in its request of 50: half, so the week is stale.
    assert report.stale and new is state


def test_failures_under_a_tenth_are_kept_from_last_week():
    ids = [f"Q{i}" for i in range(1, 1001)]
    api = Api({i: 1 for i in ids}, {i: item(i) for i in ids})
    state, _ = fetch(api, ids)
    api = Api({i: 2 for i in ids}, {i: item(i, rev=2) for i in ids}, failing={"Q1"})
    new, report = fetch(api, ids, state)
    assert not report.stale and report.failed == 50
    assert new.items["Q1"]["rev"] == 1 and new.items["Q999"]["rev"] == 2


def test_redirected_items_are_kept_under_the_tagged_id():
    target = item("Q9", rev=5)
    api = Api({"Q9": 5}, {"Q9": {**target, "redirects": {"from": "Q1", "to": "Q9"}}})
    api_call = api.__call__

    def with_redirect(params):
        if params["action"] == "query":
            return {"query": {"redirects": [{"from": "Q1", "to": "Q9"}], "pages": [{"title": "Q9", "lastrevid": 5}]}}
        return api_call({**params, "ids": "Q9"})

    state, _ = wd.Fetcher(with_redirect, lambda: NOW).refresh({"Q1"}, wd.State())
    assert state.items["Q1"]["id"] == "Q9"
    assert wd.values(state.items["Q1"], {}, SPOT)["id"] == "Q9"


def test_values_of_a_shrine():
    e = wd.compact(item(
        "Q1146088",
        P31=[{"id": "Q845945"}, {"id": "Q1"}, {"id": "Q2"}, {"id": "Q3"}],
        P571=[{"time": "+1063-00-00T00:00:00Z", "precision": 9}],
        P1435=[{"id": "Q11"}], P84=[{"id": "Q12"}], P112=[{"id": "Q13"}],
        P18=["Tsurugaoka.jpg"], P856=["https://www.hachimangu.or.jp/"], P1814=["ツルガオカハチマングウ"],
        P625=[{"latitude": 35.3260, "longitude": 139.5563}],
    ))
    labels = {"Q845945": "神社", "Q1": "a", "Q2": "b", "Q3": "c", "Q11": "史跡", "Q12": "設計者", "Q13": "源頼義"}
    assert wd.values(e, labels, SPOT) == {
        "id": "Q1146088", "description": "神奈川県鎌倉市にある神社", "reading": "ツルガオカハチマングウ",
        "kinds": ["神社", "a", "b"], "inception": "1063", "heritage": ["史跡"], "architects": ["設計者"],
        "founders": ["源頼義"], "jawiki": "鶴岡八幡宮", "image": "Tsurugaoka.jpg", "website": "https://www.hachimangu.or.jp/",
    }


def test_values_without_a_japanese_label_or_with_a_bad_website_are_left_out():
    e = wd.compact({"id": "Q1", "claims": {"P84": [claim({"id": "Q12"})], "P856": [claim("ftp://x")], "P18": [claim("A.jpg")]}})
    assert wd.values(e, {"Q12": ""}, SPOT) == {"id": "Q1", "image": "A.jpg"}
    assert wd.values(wd.compact({"id": "Q1", "claims": {}}), {}, SPOT) is None


def test_preferred_values_first_and_deprecated_never():
    e = wd.compact({"id": "Q1", "claims": {
        "P18": [claim("old.jpg", "deprecated"), claim("normal.jpg"), claim("best.jpg", "preferred")],
        "P571": [claim({"time": "+1200-00-00T00:00:00Z", "precision": 9}, "deprecated")],
    }})
    assert wd.values(e, {}, SPOT) == {"id": "Q1", "image": "best.jpg"}


def test_inception_as_osm_writes_start_dates():
    def t(time, precision):
        return wd.inception({"time": time, "precision": precision})

    assert t("+1924-03-01T00:00:00Z", 11) == "1924-03-01"
    assert t("+1924-03-00T00:00:00Z", 10) == "1924-03"
    assert t("+0794-00-00T00:00:00Z", 9) == "794"
    assert t("+1925-00-00T00:00:00Z", 8) == "1920年代"
    assert t("+1200-00-00T00:00:00Z", 7) == "C12"
    assert t("+1150-00-00T00:00:00Z", 7) == "C12"
    assert t("+1000-00-00T00:00:00Z", 6) is None
    assert t("-0300-00-00T00:00:00Z", 9) is None


def test_an_item_far_from_the_spot_or_not_a_place_is_not_used():
    far = wd.compact(item("Q1", P625=[{"latitude": 35.6812, "longitude": 139.7671}]))
    assert wd.values(far, {}, SPOT) is None
    # An outline: near its edge counts.
    assert wd.values(far, {}, (35.30, 139.55, 35.67, 139.76)) is not None

    founder = wd.compact(item("Q2", P31=[{"id": "Q5"}]))
    assert wd.values(founder, {}, SPOT) is None
    museum = wd.compact(item("Q3", P31=[{"id": "Q33506"}, {"id": "Q43229"}]))
    assert wd.values(museum, {}, SPOT) is not None


def test_state_round_trip():
    state = wd.State({"Q1": {"id": "Q1", "rev": 1, "claims": {}}}, {"Q5": "人間"}, NOW.isoformat())
    assert wd.State.from_json(state.to_json()) == state
    assert wd.State.from_json(None) == wd.State()


def test_wikidata_id_only_when_one_item():
    assert wd.wikidata_id({"wikidata": " Q42 "}) == "Q42"
    assert wd.wikidata_id({"wikidata": "Q1;Q2"}) is None
    assert wd.wikidata_id({}) is None


class Answer:
    def __init__(self, body):
        self.raw = json.dumps(body).encode()
        self.headers = {}

    def read(self):
        return self.raw

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


def test_a_too_busy_search_is_waited_for_and_asked_again(monkeypatch):
    slept = []
    answers = [{"error": {"code": "cirrussearch-too-busy-error"}}, {"query": {"geosearch": []}}, {"error": {"code": "cirrussearch-too-busy-error"}}]
    monkeypatch.setattr(wd.urllib.request, "urlopen", lambda req, timeout: Answer(answers.pop(0)))
    monkeypatch.setattr(wd.time, "sleep", slept.append)
    assert wd.http_get({"action": "query"}, retries=2, first_wait=2.0) == {"query": {"geosearch": []}}
    assert slept == [2.0]
    try:
        wd.http_get({"action": "query"}, retries=1)
        raise AssertionError("no error")
    except IOError as e:
        assert "cirrussearch-too-busy-error" in str(e)


def test_the_query_service_lag_is_not_waited_for_but_the_databases_is(monkeypatch):
    asked, slept = [], []
    answers = [
        {"error": {"code": "maxlag", "type": "wikibase-queryservice", "lag": 12.3}},
        {"query": {"pages": []}},
        {"error": {"code": "maxlag", "type": "db", "lag": 6.0}},
        {"query": {"pages": []}},
    ]
    monkeypatch.setattr(wd.urllib.request, "urlopen", lambda req, timeout: (asked.append(req.full_url), Answer(answers.pop(0)))[1])
    monkeypatch.setattr(wd.time, "sleep", slept.append)
    wd.http_get({"action": "query"})
    assert "maxlag=5" in asked[0] and "maxlag" not in asked[1] and slept == []
    wd.http_get({"action": "query"})
    assert "maxlag=5" in asked[2] and "maxlag=5" in asked[3] and slept == [5.0]
