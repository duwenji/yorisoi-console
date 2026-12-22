"""geosearch.py with a stand-in for Wikipedia's and Wikidata's APIs (platform REQ-SPOT-REFERENCES F-26)."""

from datetime import date, timedelta

import geosearch as gs

TODAY = date(2026, 12, 22)
LAT, LON = 35.7101, 139.7701  # well inside one cell

def at(sid, lat, lon, tags):
    return (sid, lat, lon, tags, (lat, lon, lat, lon))


SPOTS = [
    at("way/1", LAT, LON, {"name": "上野恩賜公園", "leisure": "park"}),
    at("way/2", LAT, LON + 0.0005, {"name": "白鬚", "man_made": "bridge"}),
    at("node/3", LAT, LON + 0.001, {"name": "遠い寺", "amenity": "place_of_worship", "religion": "buddhist"}),
    at("node/4", LAT + 0.0005, LON, {"name": "二つ"}),
    at("node/5", LAT + 0.0005, LON + 0.0005, {"name": "人"}),
    at("node/6", LAT + 0.0005, LON + 0.001, {"name": "曖昧"}),
    at("node/7", LAT + 0.001, LON, {"name": "浅草", "railway": "station"}),
    at("node/8", LAT + 0.001, LON + 0.0005, {"amenity": "bench"}),
]
HITS = [  # 0.0009° of latitude is about 100 m
    ("上野恩賜公園", LAT + 0.0009, LON), ("白鬚 (台東区)", LAT, LON + 0.0005), ("遠い寺", LAT + 0.0036, LON + 0.001),
    ("二つ (東)", LAT + 0.0005, LON), ("二つ (西)", LAT + 0.0006, LON), ("人", LAT + 0.0005, LON + 0.0005),
    ("曖昧", LAT + 0.0005, LON + 0.001), ("浅草駅", LAT + 0.001, LON), ("浅草", LAT + 0.0011, LON),
]
PAGES = {"上野恩賜公園": "Q1", "白鬚 (台東区)": "Q2", "人": "Q3", "浅草": "Q4"}
KINDS = {"Q1": ["Q22698"], "Q2": ["Q845945"], "Q3": ["Q5"], "Q4": ["Q123705"]}
LABELS = {"Q22698": "公園", "Q845945": "神社", "Q5": "ヒト", "Q123705": "地区"}


class Api:
    def __init__(self):
        self.asked: list[dict] = []

    def wikipedia(self, params):
        self.asked.append(params)
        if params.get("list") == "geosearch":
            return {"query": {"geosearch": [{"title": t, "lat": lat, "lon": lon} for t, lat, lon in HITS]}}
        pages = []
        for t in params["titles"].split("|"):
            props = {"disambiguation": ""} if t == "曖昧" else {"wikibase_item": PAGES[t]} if t in PAGES else {}
            pages.append({"title": t, "pageprops": props})
        return {"query": {"pages": pages}}

    def wikidata(self, params):
        self.asked.append(params)
        ids = params["ids"].split("|")
        if params["props"] == "claims":
            return {"entities": {i: {"claims": {"P31": [{"mainsnak": {"datavalue": {"value": {"id": k}}}} for k in KINDS[i]]}} for i in ids}}
        return {"entities": {i: {"labels": {"ja": {"value": LABELS[i]}}} for i in ids}}


def finder(api, today=TODAY, max_cells=gs.MAX_CELLS):
    return gs.Finder(api.wikipedia, api.wikidata, lambda: today, max_cells)


def test_a_spot_takes_the_one_article_of_its_name_nearby_that_is_a_place_of_its_sort():
    api = Api()
    found, state, report = finder(api).find(SPOTS, gs.State())
    assert found == {"way/1": "上野恩賜公園", "node/7": "浅草"}, "the station's article is 浅草駅's: another name"
    assert report.skipped == {"another_sort": 1, "two_articles": 1, "not_a_place": 1, "disambiguation": 1}
    assert report.found == 2 and report.cells == 1 and report.asked == 1 and report.spots == len(SPOTS)
    assert sorted(x["spot"] for x in report.samples) == ["node/7", "way/1"]
    assert next(x for x in report.samples if x["spot"] == "way/1") == {"spot": "way/1", "name": "上野恩賜公園", "title": "上野恩賜公園",
                                 "url": "https://ja.wikipedia.org/wiki/%E4%B8%8A%E9%87%8E%E6%81%A9%E8%B3%9C%E5%85%AC%E5%9C%92",
                                 "meters": 100, "kinds": ["公園"]}
    search = api.asked[0]
    assert search["list"] == "geosearch" and search["gsradius"] == "700" and search["gsnamespace"] == "0"
    assert state.labels["Q845945"] == "神社" and state.items["上野恩賜公園"]["kinds"] == ["Q22698"]


def test_what_was_found_is_asked_again_only_after_90_days():
    first = finder(Api()).find(SPOTS, gs.State())[1]
    api = Api()
    found, _, report = finder(api, TODAY + timedelta(days=89)).find(SPOTS, gs.State.from_json(first.to_json()))
    assert api.asked == [] and report.asked == 0 and found == {"way/1": "上野恩賜公園", "node/7": "浅草"}
    api = Api()
    finder(api, TODAY + timedelta(days=90)).find(SPOTS, first)
    assert [p.get("list") or p.get("props") or "pageprops" for p in api.asked] == ["geosearch", "pageprops", "claims"]


def test_only_so_many_cells_are_asked_a_run_new_ones_first():
    spots = [at(f"node/{i}", LAT + i * gs.CELL, LON, {"name": "x"}) for i in range(3)]
    old = gs.State(cells={gs.cell_of(LAT, LON): {"at": "2026-01-01", "hits": []}})
    _, state, report = finder(Api(), max_cells=2).find(spots, old)
    assert report.asked == 2 and report.pending == 1
    assert state.cells[gs.cell_of(LAT, LON)]["at"] == "2026-01-01", "the old cell waits for the new ones"


def test_a_failure_leaves_the_cell_for_next_week():
    def down(params):
        raise OSError("down")

    _, state, report = gs.Finder(down, down, lambda: TODAY).find(SPOTS[:1], gs.State())
    assert report.failed == 1 and state.cells == {}


def test_the_sorts():
    assert gs.sort_of({"bridge": "yes", "highway": "footway"}) == "bridge" and gs.sort_of({"historic": "memorial"}) is None
    assert gs.sorts_of(["アーチ橋", "仏教寺院"]) == {"bridge", "temple"} and gs.sorts_of(["地区"]) == set()
    assert gs.title_keys("白鬚 (台東区)") == gs.title_keys("白鬚")


def test_a_spot_with_an_outline_is_measured_from_it_and_searched_in_the_cells_it_reaches():
    park = ("way/9", LAT, LON, {"name": "上野恩賜公園", "leisure": "park"}, (LAT - 0.003, LON - 0.003, LAT + 0.003, LON + 0.003))
    api = Api()
    found, _, report = finder(api).find([park], gs.State())
    assert found == {"way/9": "上野恩賜公園"} and report.cells == len(gs.cells_of(LAT, LON, park[4])) > 1
    assert gs.cells_of(LAT, LON, (LAT - 0.1, LON, LAT + 0.1, LON)) == [gs.cell_of(LAT, LON)], "a long river: its middle only"
    assert round(gs.distance_to(park[4], LAT + 0.003 + 0.0009, LON)) == 100

