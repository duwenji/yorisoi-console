"""The refs layer (platform API-SPOT-TILES ST-15・ST-16, REQ-RICH-TALK F-5〜F-8) from the hand-made extract."""

import json
from pathlib import Path

import pytest

import geosearch as gs
import make_tiles
import municipal as mu
import refs as rf
import wikidata as wd
import wikipedia as wp
from test_make_tiles import HERE, POLY
from test_municipal import CATALOG, TODAY, Server
from test_wikipedia import SHRINE, TOWN

RIVER = """滑川は、神奈川県鎌倉市を流れる二級河川である。鎌倉の町を南に流れ、由比ヶ浜で相模湾に注ぐ川である。

== 歴史 ==
鎌倉時代には、川の名を場所ごとに変えて呼んだと伝わる。上流から胡桃川、滑川、座禅川、閻魔川と呼ばれていた。
"""


def fetch(ids):
    """The shrine's item (its article named), and the river's."""
    shrine = wd.compact({"id": "Q1146088", "lastrevid": 1, "sitelinks": {"jawiki": {"title": "鶴岡八幡宮"}}, "claims": {}})
    river = wd.compact({"id": "Q900", "lastrevid": 1, "sitelinks": {"jawiki": {"title": "滑川 (神奈川県)"}}, "claims": {}})
    return wd.State({"Q1146088": shrine, "Q900": river}, {}), wd.Report(items=len(ids))


ASKED: list[dict] = []


def articles(titles):
    ASKED.append(titles)
    texts = {"鶴岡八幡宮": SHRINE, "雪ノ下 (鎌倉市)": TOWN, "滑川 (神奈川県)": RIVER, "鎌倉街道": "鎌倉街道は、鎌倉と各地を結んだ中世の道の総称である。鎌倉幕府の御家人が「いざ鎌倉」と駆けつけた道と言われる。"}
    found = {t: {"rev": 1, "full": True, "title": t, "retrieved": "2026-12-13", "parts": wp.parts(texts[t], area)} for t, area in titles.items() if t in texts}
    return wp.State(found), wp.Report(titles=len(titles), full=len(found))


@pytest.fixture(scope="module")
def made(tmp_path_factory):
    out = tmp_path_factory.mktemp("refs")
    poly = out / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    ASKED.clear()
    lists = lambda: mu.collect({"catalogs": [CATALOG]}, mu.State(), Server(), TODAY)  # noqa: E731
    manifest = make_tiles.make(HERE / "fixture.osm", poly, out / "site", "2026-12-13T00:00:00Z", fetch, wikipedia=articles, municipal=lists)
    return out / "site", manifest


def refs_tiles(site: Path) -> dict[str, dict]:
    return {f.stem: json.loads(f.read_text(encoding="utf-8")) for f in (site / "v1" / "refs").glob("*.json")}


def test_the_articles_asked_are_the_spots_and_the_areas(made):
    _, manifest = made
    # The shrine by its item's article; the town and the road by their tags; the river by its item; not the ward or the nameless town.
    assert ASKED == [{"鶴岡八幡宮": False, "雪ノ下 (鎌倉市)": True, "滑川 (神奈川県)": True, "鎌倉街道": True}]
    # The shrine, and the park by the 公園一覧 (F-27).
    assert manifest["refs"]["spots"] == 2 and manifest["refs"]["areas"] == 3


def test_a_spot_s_text_is_in_its_own_tile(made):
    site, _ = made
    tiles = refs_tiles(site)
    shrine = tiles["xn70z"]["spots"]["node/1"]
    # The municipalities' lists first (the heritage, then the tourism), the board by it (F-28), then the article's parts.
    assert [(e["source"], e["part"]) for e in shrine] == [
        ("municipal-heritage", "summary"), ("municipal-tourism", "summary"), ("osm-board", "summary"),
        ("wikipedia", "summary"), ("wikipedia", "history"), ("wikipedia", "legend"),
    ]
    assert shrine[2]["license"] == "ODbL-1.0" and shrine[2]["retrieved"] == "2025-04-01"
    assert shrine[3]["title"] == "鶴岡八幡宮" and shrine[3]["license"] == "CC-BY-SA-4.0"
    assert tiles["xn70z"]["notices"].keys() == {"CC-BY-SA-4.0", "CC-BY-4.0", "CC-BY-2.1-JP", "ODbL-1.0"}


def test_the_operator_is_told_what_the_lists_gave(made):
    _, manifest = made
    told = manifest["refs"]["municipal"]
    assert told["datasets"] == 4 and told["rows"]["municipal-heritage:matched"] == 1 and told["rows"]["municipal-tourism:matched"] == 1
    assert told["rows"]["municipal-park:matched"] == 1
    assert manifest["refs"]["parts"]["municipal-heritage"] == 1 and manifest["refs"]["parts"]["municipal-park"] == 1
    assert "_municipalState" in manifest


def test_areas_go_in_every_tile_they_reach(made):
    site, manifest = made
    tiles = refs_tiles(site)
    river_tiles = {h for h, t in tiles.items() if any(a["name"] == "滑川" for a in t.get("areas", []))}
    assert len(river_tiles) >= 3, "the river crosses several tiles"
    town = next(a for a in tiles["xn70z"]["areas"] if a["name"] == "雪ノ下")
    assert town["kind"] == "town" and [e["part"] for e in town["refs"]] == ["summary", "history"]
    assert town["refs"][1]["text"].startswith("冬に雪を蓄えて")
    assert all(a["name"] != "鎌倉区" for t in tiles.values() for a in t.get("areas", []))
    assert set(manifest["refsTiles"]) == {f"refs/{h}" for h in tiles}


def test_areas_carry_where_they_are(made):
    site, _ = made
    tiles = refs_tiles(site)
    # A town its representative point, the same in every tile it is in (REQ-RICH-TALK F-7).
    towns = [a for t in tiles.values() for a in t.get("areas", []) if a["name"] == "雪ノ下"]
    assert len(towns) >= 2 and all(len(a["points"]) == 2 and a["points"] == towns[0]["points"] for a in towns)
    # A river the points of its line near each tile: each tile's points are its own.
    rivers = {h: a["points"] for h, t in tiles.items() for a in t.get("areas", []) if a["name"] == "滑川"}
    assert all(len(p) >= 2 and len(p) % 2 == 0 for p in rivers.values())
    assert len({tuple(p) for p in rivers.values()}) > 1


def test_a_line_is_thinned_to_about_200_m():
    # Some 1.1 km along a meridian: its ends and a point every 200 m between.
    pts = rf.thinned([[(35.0, 139.0), (35.01, 139.0)]])
    assert pts[0] == (35.0, 139.0) and pts[-1] == (35.01, 139.0)
    assert len(pts) == 2 + int(wd.distance_m((35.0, 139.0), (35.01, 139.0)) // rf.POINT_STEP_M)
    steps = [wd.distance_m(a, b) for a, b in zip(pts[:-2], pts[1:-1])]
    assert all(abs(s - rf.POINT_STEP_M) < 1 for s in steps)


def test_refs_tiles_match_the_schema(made):
    jsonschema = pytest.importorskip("jsonschema")
    import os

    path = Path(os.environ["SPOT_REFS_SCHEMA"]) if "SPOT_REFS_SCHEMA" in os.environ else HERE.parents[2] / "yorisoi-platform" / "docs" / "contracts" / "api" / "spot-refs.schema.json"
    if not path.is_file():
        pytest.skip(f"no schema at {path}")
    validator = jsonschema.Draft202012Validator(json.loads(path.read_text(encoding="utf-8")))
    site, _ = made
    for h, tile in refs_tiles(site).items():
        assert [e.message for e in validator.iter_errors(tile)] == [], h


def test_the_refs_hash_leaves_the_time_out(made, tmp_path):
    _, manifest = made
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    lists = lambda: mu.collect({"catalogs": [CATALOG]}, mu.State(), Server(), TODAY)  # noqa: E731
    again = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-12-20T00:00:00Z", fetch, wikipedia=articles, municipal=lists)
    assert again["refsTiles"] == manifest["refsTiles"]


def test_when_the_articles_fail_the_tiles_go_on(tmp_path):
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")

    def broken(titles):
        raise IOError("down")

    m = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-12-13T00:00:00Z", fetch, wikipedia=broken)
    assert "refsTiles" not in m and m["refs"]["failed"].startswith("OSError")
    assert (tmp_path / "site" / "v1" / "base" / "xn70z.json").is_file()


def test_the_spots_without_an_article_are_searched_by_place_and_their_articles_read(tmp_path):
    """REQ-SPOT-REFERENCES F-26: the finder gets the named spots F-1 gave no article; what it finds is read like the rest."""
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    given: list = []

    def by_place(spots):
        given.extend(spots)
        report = gs.Report(spots=len(spots), found=1, samples=[{"spot": "way/200", "title": "鎌倉街道"}])
        return {"way/200": "鎌倉街道"}, gs.State(cells={"1,2": {"at": "2026-12-13", "hits": []}}), report

    ASKED.clear()
    m = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-12-13T00:00:00Z", fetch, wikipedia=articles, geosearch=by_place)
    assert "node/1" not in {sid for sid, *_ in given}, "the shrine has its article"
    assert {"way/200"} <= {sid for sid, *_ in given} and all("name" in spot[3] for spot in given)
    assert ASKED[0]["鎌倉街道"] is False, "a spot's article: with its legend"
    assert refs_tiles(tmp_path / "site")["xn70z"]["spots"]["way/200"][0]["title"] == "鎌倉街道"
    assert m["refs"]["geosearch"]["found"] == 1 and m["refs"]["geosearch"]["samples"][0]["spot"] == "way/200"
    assert m["_geosearchState"].cells == {"1,2": {"at": "2026-12-13", "hits": []}}
    assert json.loads((tmp_path / "site" / "manifest.json").read_text(encoding="utf-8"))["refs"]["geosearch"]["found"] == 1


def test_a_spot_without_an_item_uses_its_tag_and_one_with_an_item_only_the_item():
    assert rf.spot_title({"wikipedia": "ja:長谷寺 (鎌倉市)"}, None) == "長谷寺 (鎌倉市)"
    assert rf.spot_title({"wikipedia": "ja:長谷寺", "wikidata": "Q1"}, None) is None, "an item that didn't pass the checks"
    assert rf.spot_title({"wikipedia": "en:Hase-dera"}, None) is None


def test_a_city_s_item_is_no_area():
    city = wd.compact({"id": "Q5", "sitelinks": {"jawiki": {"title": "鎌倉市"}}, "claims": {"P31": [{"rank": "normal", "mainsnak": {"snaktype": "value", "datavalue": {"value": {"id": "Q1059478"}}}}]}})
    a = rf.Area("node", 1, "town", "鎌倉", {"name": "鎌倉", "place": "suburb", "wikidata": "Q5"})
    assert rf.area_title(a, wd.State({"Q5": city}, {})) is None


def test_every_license_of_the_schema_has_its_notice():
    import os

    path = Path(os.environ["SPOT_REFS_SCHEMA"]) if "SPOT_REFS_SCHEMA" in os.environ else HERE.parents[2] / "yorisoi-platform" / "docs" / "contracts" / "api" / "spot-refs.schema.json"
    if not path.is_file():
        pytest.skip(f"no schema at {path}")
    assert set(rf.NOTICES) == set(json.loads(path.read_text(encoding="utf-8"))["$defs"]["license"]["enum"])


DONOR_OSM = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" version="1" lat="35.6850" lon="139.8150"/>
  <node id="2" version="1" lat="35.6850" lon="139.8250"/>
  <node id="3" version="1" lat="35.6853" lon="139.8150"/>
  <node id="4" version="1" lat="35.6853" lon="139.8250"/>
  <node id="5" version="1" lat="35.6846" lon="139.8150"/>
  <node id="6" version="1" lat="35.6846" lon="139.8250"/>
  <node id="7" version="1" lat="35.6500" lon="139.8150"/>
  <node id="8" version="1" lat="35.6500" lon="139.8250"/>
  <way id="10" version="1"><nd ref="1"/><nd ref="2"/><tag k="name" v="小名木川"/><tag k="waterway" v="river"/></way>
  <way id="11" version="1"><nd ref="3"/><nd ref="4"/><nd ref="6"/><nd ref="5"/><nd ref="3"/></way>
  <relation id="20" version="1">
    <member type="way" ref="11" role="outer"/>
    <tag k="type" v="multipolygon"/><tag k="name" v="小名木川"/><tag k="natural" v="water"/><tag k="water" v="river"/>
    <tag k="wikipedia" v="ja:小名木川"/><tag k="wikidata" v="Q11459325"/>
  </relation>
  <way id="12" version="1"><nd ref="7"/><nd ref="8"/><tag k="name" v="小名木川"/><tag k="waterway" v="river"/></way>
  <way id="13" version="1"><nd ref="1"/><nd ref="2"/><tag k="name" v="名のない堀"/><tag k="waterway" v="canal"/></way>
</osm>
"""


def test_a_river_s_line_takes_the_article_of_its_water_of_the_same_name_nearby(tmp_path):
    # REQ-AREA-MATERIALS D-8: the line has no article; its water 30 m away has one. The same name 4 km off, or another name, doesn't.
    pbf = tmp_path / "donor.osm"
    pbf.write_text(DONOR_OSM, encoding="utf-8")
    areas = {a.key: a for a in rf.read_areas(pbf)}
    assert set(areas) == {"way/10"}
    line = areas["way/10"]
    assert line.kind == "river" and line.name == "小名木川"
    assert line.tags["wikipedia"] == "ja:小名木川" and line.tags["wikidata"] == "Q11459325"
    assert rf.area_wikidata_ids(pbf) == {"Q11459325"}
