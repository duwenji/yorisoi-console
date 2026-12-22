"""make_tiles.py against a hand-made extract (platform API-SPOT-TILES)."""

import json
import os
from pathlib import Path

import pytest

import make_tiles
import wikidata as wd

HERE = Path(__file__).parent
# A small square around the fixture: tiles xn70z and its neighbours.
POLY = "test\n1\n 139.54 35.31\n 139.57 35.31\n 139.57 35.335\n 139.54 35.335\n 139.54 35.31\nEND\nEND\n"


ASKED: list[set[str]] = []


def fetch(ids):
    """Stands in for wikidata.Fetcher.refresh: a shrine's item, and a city's item on the park (wrongly)."""
    ASKED.append(ids)
    shrine = wd.compact({
        "id": "Q1146088", "lastrevid": 1, "descriptions": {"ja": {"value": "鎌倉の神社"}}, "sitelinks": {"jawiki": {"title": "鶴岡八幡宮"}},
        "claims": {"P1435": [{"rank": "normal", "mainsnak": {"snaktype": "value", "datavalue": {"value": {"id": "Q11"}}}}]},
    })
    city = wd.compact({"id": "Q5", "claims": {"P31": [{"rank": "normal", "mainsnak": {"snaktype": "value", "datavalue": {"value": {"id": "Q494721"}}}}]}, "descriptions": {"ja": {"value": "市"}}})
    cafe = wd.compact({"id": "Q77", "lastrevid": 1, "descriptions": {"ja": {"value": "鎌倉の喫茶店"}}})
    return wd.State({"Q1146088": shrine, "Q5": city, "Q77": cafe}, {"Q11": "史跡"}), wd.Report(items=len(ids), fetched=3)


@pytest.fixture(scope="module")
def made(tmp_path_factory):
    out = tmp_path_factory.mktemp("tiles")
    poly = out / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    ASKED.clear()
    manifest = make_tiles.make(HERE / "fixture.osm", poly, out / "site", "2026-10-28T00:00:00Z", fetch)
    manifest["asked"] = list(ASKED)
    return out / "site", manifest


def tile(site: Path, layer: str, h: str) -> dict:
    return json.loads((site / "v1" / layer / f"{h}.json").read_text(encoding="utf-8"))


def by_id(items: list[dict]) -> dict[str, dict]:
    return {e["id"]: e for e in items}


def test_geohash():
    assert make_tiles.encode(35.6812, 139.7671) == "xn76u"
    assert make_tiles.encode(35.3262, 139.5566) == "xn70z"
    assert make_tiles.encode(35.8327, 140.1456) == "xn7ev"


def test_every_tile_the_area_reaches_is_written_even_empty(made):
    site, manifest = made
    hashes = {k.split("/")[1] for k in manifest["tiles"]}
    assert "xn70z" in hashes
    assert len(hashes) == len(make_tiles.covering(make_tiles.read_poly(site.parent / "area.poly")))
    for h in hashes:
        assert (site / "v1" / "base" / f"{h}.json").is_file()
        assert (site / "v1" / "shops" / f"{h}.json").is_file()
        assert (site / "v1" / "errands" / f"{h}.json").is_file()


def test_spots_with_their_names_tags_and_outlines(made):
    site, _ = made
    base = tile(site, "base", "xn70z")
    assert base["format"] == "yorisoi-spot-tile" and base["version"] == 1 and base["layer"] == "base"
    assert base["license"] == "ODbL-1.0" and base["osmTimestamp"] == "2026-10-28T00:00:00Z"
    spots = by_id(base["spots"])
    assert set(spots) == {"node/1", "way/200", "way/201", "relation/300"}
    assert spots["node/1"]["tags"]["name:ja"] == "神社"
    assert "shape" not in spots["node/1"]

    park = spots["way/200"]
    assert park["shape"]["area"] is True
    # The centre of its box, rounded; the point 0.1m off the edge is cut.
    assert (park["lat"], park["lon"]) == (35.319, 139.5505)
    assert len(park["shape"]["lines"][0]) == 10
    assert spots["way/201"]["shape"]["area"] is False

    pond = spots["relation/300"]
    assert pond["shape"]["area"] is True
    assert pond["shape"]["lines"] == [[35.33, 139.56, 35.33, 139.562, 35.329, 139.562, 35.33, 139.56]]


def test_amenities_as_the_apps_search_them(made):
    site, _ = made
    facilities = by_id(tile(site, "base", "xn70z")["facilities"])
    assert {k: f["kind"] for k, f in facilities.items()} == {
        "node/3": "TOILETS", "node/5": "SHELTER", "node/7": "BENCH", "node/10": "CONVENIENCE_STORE",
    }
    assert facilities["node/5"]["publicTransport"] is True
    assert "name" not in facilities["node/3"]
    assert facilities["node/10"]["name"] == "Konbini"


def test_shops_without_chains_in_their_own_layer(made):
    site, _ = made
    shops = tile(site, "shops", "xn70z")
    assert set(shops) >= {"shops"} and "spots" not in shops
    assert [s["id"] for s in shops["shops"]] == ["node/8"]


def test_errands_with_chains_in_their_own_layer(made):
    """REQ-REQUESTS F-4: the places a request can be for, chains too, with only the tags a request reads."""
    site, _ = made
    errands = tile(site, "errands", "xn70z")
    assert set(errands) >= {"errands"} and "spots" not in errands and "shops" not in errands
    found = by_id(errands["errands"])
    assert list(found) == ["node/8", "node/9", "node/12", "node/13", "node/14"]
    assert found["node/12"]["tags"] == {
        "amenity": "fast_food", "brand": "Burger", "cuisine": "burger", "name": "Burger",
        "opening_hours": "Mo-Su 07:00-23:00", "wheelchair": "yes",
        "payment:cash": "yes", "payment:credit_cards": "yes", "toilets": "yes", "website": "https://burger.example/",
    }
    assert "wikidata" not in found["node/8"]["tags"]
    # REQ-WIKIDATA F-31: an errand's Wikidata values, as a spot's.
    assert found["node/8"]["wikidata"] == {"id": "Q77", "description": "鎌倉の喫茶店"}


def test_errands_leave_the_base_and_shops_layers_as_they_were(made):
    """AC-2: an element only for errands goes in no other layer, and the others keep their places."""
    site, _ = made
    base = tile(site, "base", "xn70z")
    ids = {e["id"] for e in base["spots"] + base["facilities"]} | {e["id"] for e in tile(site, "shops", "xn70z")["shops"]}
    assert not ids & {"node/9", "node/12", "node/13", "node/14"}
    assert "node/8" in ids


def test_traffic_signals(made):
    site, _ = made
    assert tile(site, "base", "xn70z")["signals"] == [35.31655, 139.55012]


def test_the_hash_leaves_the_times_out(made, tmp_path):
    site, manifest = made
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    again = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-11-04T00:00:00Z", fetch)
    assert again["tiles"] == manifest["tiles"]
    assert manifest["counts"] == {"spots": 4, "facilities": 4, "shops": 1, "signals": 1, "errands": 5}


def test_tiles_match_the_schema(made):
    """The JSON Schema of API-SPOT-TILES, from yorisoi-platform (SPOT_TILE_SCHEMA, or the folder beside this one)."""
    jsonschema = pytest.importorskip("jsonschema")
    path = Path(os.environ.get("SPOT_TILE_SCHEMA", HERE.parents[2] / "yorisoi-platform" / "docs" / "contracts" / "api" / "spot-tile.schema.json"))
    if not path.is_file():
        pytest.skip(f"no schema at {path}")
    validator = jsonschema.Draft202012Validator(json.loads(path.read_text(encoding="utf-8")))
    site, _ = made
    for f in (site / "v1").rglob("*.json"):
        errors = [e.message for e in validator.iter_errors(json.loads(f.read_text(encoding="utf-8")))]
        assert errors == [], f


def test_spots_get_their_wikidata_values(made):
    site, manifest = made
    # The spots' and the errands' items are fetched (REQ-WIKIDATA F-31), and the shops' only as errands.
    assert manifest["asked"] == [{"Q1146088", "Q5", "Q77"}]
    spots = by_id(tile(site, "base", "xn70z")["spots"])
    assert spots["node/1"]["wikidata"] == {"id": "Q1146088", "description": "鎌倉の神社", "heritage": ["史跡"], "jawiki": "鶴岡八幡宮"}
    assert spots["node/1"]["tags"]["wikidata"] == "Q1146088"
    # The park's item is a city: left out.
    assert "wikidata" not in spots["way/200"]
    assert manifest["wikidata"]["spots"] == 1 and manifest["wikidata"]["errands"] == 1 and not manifest["wikidata"]["stale"]
    assert all("wikidata" not in s for s in tile(site, "shops", "xn70z")["shops"])


def test_a_travelers_facilities_are_facilities():
    # TabiGuide REQ-TABIGUIDE F-3: a staffed office only, not a board or a map; lockers unless private.
    office = {"name": "浅草文化観光センター", "tourism": "information", "information": "office"}
    assert make_tiles.classify(office) == ("facility", "TOURIST_INFO")
    assert make_tiles.classify({"name": "案内板", "tourism": "information", "information": "board"}) is None
    # Offices for adult entertainment, tagged the same.
    assert make_tiles.classify({**office, "name": "吉原優良店 無料案内所"}) is None
    assert make_tiles.classify({**office, "name": "無料情報館YASUポケ"}) is None
    assert make_tiles.classify({**office, "name": "北口総合案内所", "min_age": "18"}) is None
    assert make_tiles.classify({"amenity": "luggage_locker"}) == ("facility", "LUGGAGE_LOCKER")
    assert make_tiles.classify({"amenity": "luggage_locker", "access": "private"}) is None


def test_stations_bridges_slopes_libraries_and_theatres_are_spots():
    spot = ("spot", None)
    assert make_tiles.classify({"name": "鎌倉", "railway": "station"}) == spot
    assert make_tiles.classify({"name": "日本橋", "man_made": "bridge"}) == spot
    assert make_tiles.classify({"name": "日本橋", "highway": "primary", "bridge": "yes"}, "way") == spot
    assert make_tiles.classify({"name": "九段坂", "highway": "secondary"}, "way") == spot
    assert make_tiles.classify({"name": "中央図書館", "amenity": "library"}) == spot
    assert make_tiles.classify({"name": "歌舞伎座", "amenity": "theatre"}) == spot
    # Only road ways whose names end so; not a building, a bus stop or a street named after one.
    assert make_tiles.classify({"name": "坂本ビル", "building": "yes"}, "way") is None
    assert make_tiles.classify({"name": "九段坂", "highway": "bus_stop"}) is None
    assert make_tiles.classify({"name": "板橋通り", "highway": "primary", "bridge": "yes"}, "way") is None
    assert make_tiles.classify({"name": "日本橋", "highway": "primary"}, "way") is None
    assert make_tiles.classify({"name": "日本橋", "highway": "primary", "bridge": "no"}, "way") is None
    # Markets stay a shop kind.
    assert make_tiles.classify({"name": "朝市", "amenity": "marketplace"}) == ("shop", "market")


def test_base_tiles_get_the_towns_readings_and_match_the_schema(tmp_path):
    """API-SPOT-TILES「町名の読み」: `places` in the base tiles that have towns, in the content's hash."""
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    readings = {"xn70z": [{"name": "雪ノ下", "reading": "ゆきのした"}], "zzzzz": [{"name": "外", "reading": "そと"}]}
    m = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-10-28T00:00:00Z", places=lambda: (readings, {"towns": 1}))
    assert tile(tmp_path / "site", "base", "xn70z")["places"] == readings["xn70z"]
    others = [k for k in m["tiles"] if k.startswith("base/") and k != "base/xn70z"]
    assert others and all("places" not in tile(tmp_path / "site", "base", k.split("/")[1]) for k in others)
    assert "places" not in tile(tmp_path / "site", "shops", "xn70z")
    assert not (tmp_path / "site" / "v1" / "base" / "zzzzz.json").exists(), "no tile is made for a town outside the area"
    assert m["places"] == {"towns": 1}
    plain = make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "plain", "2026-10-28T00:00:00Z")
    assert plain["tiles"]["base/xn70z"] != m["tiles"]["base/xn70z"]
    assert all(plain["tiles"][k] == m["tiles"][k] for k in others), "the tiles without towns keep their hash"

    jsonschema = pytest.importorskip("jsonschema")
    path = Path(os.environ.get("SPOT_TILE_SCHEMA", HERE.parents[2] / "yorisoi-platform" / "docs" / "contracts" / "api" / "spot-tile.schema.json"))
    if not path.is_file():
        pytest.skip(f"no schema at {path}")
    validator = jsonschema.Draft202012Validator(json.loads(path.read_text(encoding="utf-8")))
    assert [e.message for e in validator.iter_errors(tile(tmp_path / "site", "base", "xn70z"))] == []


def test_last_week_s_readings_stay_when_this_week_s_cannot_be_made(tmp_path):
    import events as ev
    from test_places import KEN_ALL, OAZA

    state, cache = tmp_path / "places", tmp_path / "isj"
    versions = {"gaiku": "24.0a", "oaza": "19.0b"}

    def ok(url, **_):
        return ev.Response(200, KEN_ALL if "japanpost" in url else OAZA)

    def down(url, **_):
        return ev.Response(503)

    # Every prefecture's zip is needed; here only Tokyo's is put in the cache.
    (cache / "oaza" / "19.0b").mkdir(parents=True)
    for p in range(1, 48):
        (cache / "oaza" / "19.0b" / f"{p:02d}.zip").write_bytes(OAZA)
    tiles, report = make_tiles.towns(str(state), str(cache), versions, ok)
    assert tiles["xn77w"][1] == {"name": "大谷田", "reading": "おおやた"} and "failed" not in report
    assert (state / "utf_ken_all.zip").is_file() and (state / "places.json.gz").is_file()

    (cache / "oaza" / "19.0b" / "13.zip").unlink()
    kept, why = make_tiles.towns(str(state), str(cache), versions, down)
    assert kept == tiles and why["kept"] and "failed" in why and why["towns"] == report["towns"]

    first, none = make_tiles.towns(str(tmp_path / "empty"), str(tmp_path / "nothing"), versions, down)
    assert first == {} and "failed" in none


def test_information_boards_with_a_text_are_read_for_the_refs_only(made):
    """REQ-SPOT-REFERENCES F-28: a board goes in no tile of its own; one without a text isn't read."""
    boards = [w for w in make_tiles.read(HERE / "fixture.osm")[0] if w.what == make_tiles.BOARD]
    assert [(w.type, w.id) for w in boards] == [("node", 17)]
    site, _ = made
    base = tile(site, "base", "xn70z")
    assert "node/17" not in {e["id"] for e in base["spots"] + base["facilities"]}

