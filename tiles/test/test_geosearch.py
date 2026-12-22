"""geosearch.py with a stand-in for Wikipedia's and Wikidata's APIs (platform REQ-SPOT-REFERENCES F-26)."""

import geosearch as gs

LAT, LON = 35.7101, 139.7701
POINT = (LAT, LON, LAT, LON)


def test_the_one_article_of_the_spot_s_name_within_300_m():
    hits = [("上野恩賜公園", LAT + 0.0009, LON), ("上野動物園", LAT, LON), ("上野恩賜公園", LAT + 0.0036, LON)]
    assert gs.candidate({"name": "上野恩賜公園"}, POINT, hits) == ("上野恩賜公園", 100)
    assert gs.candidate({"name": "白鬚"}, POINT, [("白鬚 (台東区)", LAT, LON)]) == ("白鬚 (台東区)", 0), "the qualifier left out"
    assert gs.candidate({"name": "二つ"}, POINT, [("二つ (東)", LAT, LON), ("二つ (西)", LAT, LON)]) == "two_articles"
    assert gs.candidate({"name": "遠い寺"}, POINT, [("遠い寺", LAT + 0.0036, LON)]) is None, "400 m away"
    assert gs.candidate({"amenity": "bench"}, POINT, hits) is None


def test_a_spot_with_a_shape_is_measured_from_it_and_searched_far_enough():
    park = {"lat": LAT, "lon": LON, "shape": {"area": True, "lines": [[LAT - 0.003, LON - 0.003, LAT + 0.003, LON + 0.003, LAT - 0.003, LON - 0.003]]}}
    box = gs.box_of(park)
    assert box == (LAT - 0.003, LON - 0.003, LAT + 0.003, LON + 0.003) and gs.box_of({"lat": LAT, "lon": LON}) == POINT
    assert round(gs.distance_to(box, LAT + 0.003 + 0.0009, LON)) == 100
    assert gs.candidate({"name": "上野恩賜公園"}, box, [("上野恩賜公園", LAT + 0.0039, LON)]) == ("上野恩賜公園", 100)
    assert gs.search_radius(POINT) == 300 and 700 < gs.search_radius(box) < 800
    assert gs.search_radius((30.0, 130.0, 31.0, 131.0)) == gs.MAX_SEARCH_M


def test_the_search_asks_the_main_namespace_from_the_middle():
    asked = []

    def get(params):
        asked.append(params)
        return {"query": {"geosearch": [{"title": "浅草寺", "lat": 35.7147, "lon": 139.7967}]}}

    assert gs.search(get, POINT) == [("浅草寺", 35.7147, 139.7967)]
    assert asked[0]["gscoord"] == f"{LAT}|{LON}" and asked[0]["gsradius"] == "300" and asked[0]["gsnamespace"] == "0"


def api(pageprops, kinds=(), labels=None):
    def get(params):
        return {"query": {"pages": [{"title": params["titles"], "pageprops": pageprops}]}}

    def get_wikidata(params):
        ids = params["ids"].split("|")
        if params["props"] == "claims":
            return {"entities": {i: {"claims": {"P31": [{"mainsnak": {"datavalue": {"value": {"id": k}}}} for k in kinds]}} for i in ids}}
        return {"entities": {i: {"labels": {"ja": {"value": (labels or {})[i]}}} for i in ids}}

    return get, get_wikidata


def test_an_article_s_item_and_why_it_isn_t_the_spot_s():
    park = {"name": "Park", "leisure": "park"}
    item = gs.kinds(*api({"wikibase_item": "Q1"}, ["Q22698"], {"Q22698": "都市公園"}), "Park")
    assert item == gs.Item(False, "Q1", ["Q22698"], ["都市公園"]) and gs.refusal(park, item) is None
    assert gs.refusal(park, gs.kinds(*api({"disambiguation": ""}), "Park")) == "disambiguation"
    assert gs.refusal(park, gs.kinds(*api({}), "Park")) == "no_item"
    assert gs.refusal(park, gs.kinds(*api({"wikibase_item": "Q2"}, ["Q5"], {"Q5": "ヒト"}), "Park")) == "not_a_place"
    assert gs.refusal(park, gs.kinds(*api({"wikibase_item": "Q3"}, ["Q12280"], {"Q12280": "橋"}), "Park")) == "another_sort"
    assert gs.refusal({"name": "浅草"}, gs.kinds(*api({"wikibase_item": "Q4"}, ["Q9"], {"Q9": "橋"}), "浅草")) is None, "a spot of no known sort"


def test_the_sorts():
    assert gs.sort_of({"bridge": "yes", "highway": "footway"}) == "bridge" and gs.sort_of({"historic": "memorial"}) is None
    assert gs.sorts_of(["アーチ橋", "仏教寺院"]) == {"bridge", "temple"} and gs.sorts_of(["地区"]) == set()
