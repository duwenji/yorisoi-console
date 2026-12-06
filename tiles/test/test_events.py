"""events.py, and the events layer in make_tiles.py and publish.py (platform REQ-LOCAL-EVENTS)."""

import gzip
import io
import json
import os
import zipfile
from datetime import date
from pathlib import Path

import pytest

import event_rows as er
import events as ev
import isj
import make_tiles
import publish

HERE = Path(__file__).parent
TODAY = date(2026, 11, 18)
POLY = "test\n1\n 139.54 35.31\n 139.57 35.31\n 139.57 35.335\n 139.54 35.335\n 139.54 35.31\nEND\nEND\n"
CONFIG = {
    "catalogs": [{"name": "BODIK", "api": "https://cat.example/api/3/action/package_search", "q": "イベント"}],
    "blocked": [{"url": "https://cat.example/blocked.csv", "reason": "test"}],
    "exclude_words": ["講座", "研修"],
    "keep_words": ["祭", "まつり", "朝市"],
    "isj": {"gaiku": "24.0a", "oaza": "19.0b"},
}
HEADER = "全国地方公共団体コード,ID,地方公共団体名,イベント名,開始日,終了日,開始時間,終了時間,概要,開催条件,場所名称,所在地_連結表記,緯度,経度,URL\n"
LIST = HEADER + "\n".join([
    # F-14: the venue is a spot of the fixture (神社).
    "142042,E1,神奈川県鎌倉市,神社の秋まつり,2026-11-21,2026-11-22,10:00,0.75,境内で神輿が出ます,雨天中止,神社,,,,https://kamakura.example/matsuri",
    # F-15: the address to the 大字 only, an area.
    "142042,E2,神奈川県鎌倉市,雪ノ下の朝市,2026-11-20,,7:00,,,,鶴岡会館前,神奈川県鎌倉市雪ノ下,,,",
    # F-13: the list's own position, inside the city.
    "142042,E3,神奈川県鎌倉市,浜の朝市,2026-12-01,,,,,,由比ガ浜,,35.3170,139.5530,",
    # Left out: a lecture (F-10), a vague date (F-8), out of the 30 days (D-5), no place (F-15).
    "142042,E4,神奈川県鎌倉市,歴史講座,2026-11-21,,,,,,中央公民館,,,,",
    "142042,E5,神奈川県鎌倉市,春のまつり,4月下旬,5月上旬,,,,,どこか,,,,",
    "142042,E6,神奈川県鎌倉市,年末まつり,2026-12-31,,,,,,どこか,,,,",
    "142042,E7,神奈川県鎌倉市,遠くのまつり,2026-11-21,,,,,,知らない場所,東京都千代田区丸の内,,,",
]) + "\n"


def zipped(name, text):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(name, text.encode("cp932"))
    return buf.getvalue()


OAZA = zipped("14000-19.0b/14_2025.csv", "h\n14,神奈川県,14204,鎌倉市,142040001000,雪ノ下,35.3250,139.5560,0,1\n14,神奈川県,14204,鎌倉市,142040002000,由比ガ浜,35.3100,139.5450,0,1\n")
GAIKU = zipped("14_2025.csv", "h\n神奈川県,鎌倉市,雪ノ下,,2,9,0,0,35.3240,139.5570,0,1,0,0\n")


def ckan(results, count=None):
    return ev.Response(200, json.dumps({"result": {"count": len(results) if count is None else count, "results": results}}).encode())


PKG = {
    "id": "d1", "name": "kamakura-events", "title": "鎌倉市イベント一覧", "license_id": "cc-by-4.0", "organization": {"title": "鎌倉市"},
    "resources": [{"url": "https://city.example/events.csv", "format": "CSV"}, {"url": "https://city.example/events.pdf", "format": "PDF"}],
}


class Web:
    """The catalog, the city's list and MLIT's zips; [fail] are the URLs that don't answer."""

    def __init__(self, list_text=LIST, fail=()):
        self.list_text, self.fail, self.asked = list_text, set(fail), []

    def __call__(self, url, etag=None, last_modified=None, method="GET"):
        self.asked.append((url, etag, method))
        if any(f in url for f in self.fail):
            raise IOError("down")
        if url.startswith("https://cat.example/"):
            nc = {**PKG, "id": "d2", "title": "非営利のイベント", "license_id": "cc-by-nc-4.0", "resources": [{"url": "https://city.example/nc.csv", "format": "CSV"}]}
            other = {**PKG, "id": "d3", "title": "人口", "resources": [{"url": "https://city.example/pop.csv", "format": "CSV"}]}
            blocked = {**PKG, "id": "d4", "resources": [{"url": "https://cat.example/blocked.csv", "format": "CSV"}]}
            return ckan([PKG, nc, other, blocked])
        if url == "https://city.example/events.csv":
            if etag == "v1":
                return ev.Response(304)
            return ev.Response(200, self.list_text.encode("cp932"), etag="v1")
        if "nlftp.mlit.go.jp" in url:
            if method == "HEAD":
                return ev.Response(404)
            return ev.Response(200, GAIKU if "24.0a" in url else OAZA)
        return ev.Response(404)


def store(web, kept=None):
    kept = {} if kept is None else kept
    return ev.IsjStore(CONFIG["isj"], kept.get, kept.__setitem__, web)


def collected(web=None, state=None):
    web = web or Web()
    return ev.collect(CONFIG, state or ev.State(), web, store(web), today=TODAY)


SPOTS = {"神社": [(35.3190, 139.5506)], "鶴岡会館前": [(35.32, 139.55), (35.315, 139.548)]}


def test_licenses_the_batch_may_use():
    """F-4."""
    lic = lambda i, t="": ev.license_of({"license_id": i, "license_title": t})  # noqa: E731
    assert lic("cc-by-4.0") == "CC-BY-4.0"
    assert lic("", "Creative Commons Attribution 4.0 International") == "CC-BY-4.0"
    assert lic("", "Creative Commons Attribution") == "CC-BY"
    assert lic("cc-by-2.1") == "CC-BY-2.1-JP"
    assert lic("cc-zero") == "CC0-1.0"
    assert lic("", "Public Data License 1.0") == "PDL-1.0"
    for no in ("cc-by-nc-4.0", "cc-by-sa", "cc-by-nd-4.0", "other-closed", ""):
        assert lic(no) is None, no


def test_the_catalog_gives_the_csvs_of_event_lists_under_a_usable_license():
    """F-1, F-2, F-4."""
    found = ev.discover(CONFIG["catalogs"][0], Web())
    assert [(d.url, d.license, d.page) for d in found] == [
        ("https://city.example/events.csv", "CC-BY-4.0", "https://cat.example/dataset/kamakura-events"),
        ("https://cat.example/blocked.csv", "CC-BY-4.0", "https://cat.example/dataset/kamakura-events"),
    ]


def test_the_rows_kept_are_the_events_to_drop_in_on_in_the_next_30_days():
    """F-5, F-8, F-10〜F-12, D-5."""
    c = collected()
    assert [x.row.get("id") for x in c.candidates] == ["E1", "E2", "E3", "E7"]
    counts = c.report.datasets["https://city.example/events.csv"]
    assert (counts["read"], counts["no_date"], counts["out_of_window"], counts["kind"]) == (7, 1, 1, 1)
    assert "https://cat.example/blocked.csv" not in c.state.datasets
    assert c.report.new == ["https://city.example/events.csv"]
    assert sorted(c.prefectures) == [14]
    assert c.report.words["exclude:講座"] == 1


def test_an_unchanged_list_is_not_sent_again_and_a_missing_one_is_used_once_more():
    """F-6."""
    first = collected()
    web = Web()
    again = collected(web, ev.State.from_json(first.state.to_json()))
    assert ("https://city.example/events.csv", "v1", "GET") in web.asked
    assert len(again.candidates) == 4 and not again.report.new
    down = collected(Web(fail=["city.example"]), again.state)
    assert len(down.candidates) == 4 and down.state.lists["https://city.example/events.csv"]["staleRuns"] == 1
    gone = collected(Web(fail=["city.example"]), down.state)
    assert gone.candidates == [] and "https://city.example/events.csv" not in gone.state.lists


def test_a_catalog_that_does_not_answer_keeps_last_weeks_lists():
    first = collected()
    c = collected(Web(fail=["cat.example"]), ev.State.from_json(first.state.to_json()))
    assert len(c.candidates) == 4 and c.report.errors[0].startswith("catalog BODIK")


def test_positions_from_the_list_a_spot_or_the_address():
    """F-13〜F-15, AC-4."""
    located = {e.row.get("id"): e for e in ev.locate(collected(), SPOTS)}
    assert (located["E1"].lat, located["E1"].lon, located["E1"].precision) == (35.3190, 139.5506, "point")
    assert (located["E2"].precision, located["E2"].area) == ("area", "鎌倉市雪ノ下")  # the venue's name is two places
    assert (located["E3"].lat, located["E3"].precision) == (35.3170, "point")
    assert "E7" not in located  # a Tokyo address in a Kamakura list
    assert located["E1"].id == "142042:E1" and located["E1"].publisher == "神奈川県鎌倉市"


def test_a_position_outside_the_municipality_is_not_trusted():
    text = HEADER + "142042,E9,神奈川県鎌倉市,浜の朝市,2026-12-01,,,,,,どこか,,35.6800,139.7600,\n"
    assert ev.locate(collected(Web(text)), {}) == []


def test_more_than_one_venue_is_an_area():
    """F-16."""
    text = HEADER + "142042,E8,神奈川県鎌倉市,街なかまつり,2026-11-21,,,,,,雪ノ下ほか,神奈川県鎌倉市雪ノ下2,,,\n"
    [e] = ev.locate(collected(Web(text)), {})
    assert (e.precision, e.area) == ("area", "鎌倉市雪ノ下")


def test_the_same_event_twice_is_kept_once_as_a_point():
    """F-20."""
    d = ev.Dataset("u", "d", "t", "p", "page", "CC-BY-4.0", "c")
    one = ev.Event("1:a", "朝市", TODAY, TODAY, "v", 35.0, 139.0, "area", "x", er.Row({}), d, "p")
    two = ev.Event("1:b", "朝市", TODAY, TODAY, "v", 35.0005, 139.0, "point", None, er.Row({}), d, "p")
    far = ev.Event("1:c", "朝市", TODAY, TODAY, "v", 35.1, 139.0, "point", None, er.Row({}), d, "p")
    assert [e.id for e in ev.merge([one, two, far])] == ["1:b", "1:c"]


def test_the_tile_event():
    """F-18."""
    located = {e.row.get("id"): e for e in ev.locate(collected(), SPOTS)}
    e1 = ev.as_tile_event(located["E1"])
    assert e1 == {
        "id": "142042:E1", "name": "神社の秋まつり", "startDate": "2026-11-21", "endDate": "2026-11-22", "startTime": "10:00", "endTime": "18:00",
        "venue": "神社", "lat": 35.319, "lon": 139.5506, "precision": "point", "summary": "境内で神輿が出ます", "conditions": "雨天中止",
        "url": "https://kamakura.example/matsuri",
        "source": {"publisher": "神奈川県鎌倉市", "dataset": "https://cat.example/dataset/kamakura-events", "license": "CC-BY-4.0"},
    }
    e2 = ev.as_tile_event(located["E2"])
    assert e2["area"] == "鎌倉市雪ノ下" and "url" not in e2 and "summary" not in e2


def schema():
    jsonschema = pytest.importorskip("jsonschema")
    path = Path(os.environ.get("SPOT_TILE_SCHEMA", HERE.parents[2] / "yorisoi-platform" / "docs" / "contracts" / "api" / "spot-tile.schema.json"))
    if not path.is_file():
        pytest.skip(f"no schema at {path}")
    return jsonschema.Draft202012Validator(json.loads(path.read_text(encoding="utf-8")))


def make(tmp_path, events):
    poly = tmp_path / "area.poly"
    poly.write_text(POLY, encoding="utf-8")
    return make_tiles.make(HERE / "fixture.osm", poly, tmp_path / "site", "2026-11-17T00:00:00Z", None, events)


def test_the_batch_writes_the_events_layer_and_its_sources(tmp_path):
    """F-6a, F-17, F-19, AC-5: the venue 神社 is found among the spots read from the extract."""
    m = make(tmp_path, lambda: collected())
    tiles = sorted(m["eventTiles"])
    assert tiles and all(k.startswith("events/") for k in tiles)
    files = sorted((tmp_path / "site" / "v1" / "events").glob("*.json"))
    assert len(files) == len(tiles)
    validator = schema()
    names = []
    for f in files:
        tile = json.loads(f.read_text(encoding="utf-8"))
        assert [e.message for e in validator.iter_errors(tile)] == [], f
        assert (tile["layer"], tile["eventsFrom"], tile["eventsUntil"]) == ("events", "2026-11-18", "2026-12-18")
        names += [e["name"] for e in tile["events"]]
    assert sorted(names) == ["浜の朝市", "神社の秋まつり", "雪ノ下の朝市"]
    shrine = json.loads((tmp_path / "site" / "v1" / "events" / f"{make_tiles.encode(35.319, 139.5506)}.json").read_text(encoding="utf-8"))
    assert any(e["venue"] == "神社" and e["precision"] == "point" for e in shrine["events"])
    assert m["events"]["events"] == 3 and m["events"]["sources"][0]["license"] == "CC-BY-4.0"
    assert any("大字・町丁目位置参照情報" in f for f in m["events"]["isjFiles"])
    assert "eventTiles" not in json.dumps(m["tiles"])  # not counted with the spot tiles (publish's drop check)
    assert isinstance(m.pop("_eventsState"), ev.State)


def test_a_failure_of_the_events_leaves_the_spot_tiles_as_they_are(tmp_path):
    """F-6b, AC-6a."""
    def broken():
        raise IOError("catalog down")

    m = make(tmp_path, broken)
    assert "eventTiles" not in m and m["events"]["failed"] == "OSError: catalog down"
    assert m["tiles"] and not (tmp_path / "site" / "v1" / "events").exists()


def manifest(tiles, event_tiles=None, events=None):
    m = {"osmTimestamp": "t", "tiles": tiles, "counts": {"spots": 1}}
    if event_tiles is not None:
        m["eventTiles"] = event_tiles
    if events is not None:
        m["events"] = events
    return m


def test_publish_uploads_and_deletes_the_events_tiles_by_their_own_list():
    old = manifest({"base/a": "1"}, {"events/a": "1", "events/b": "2"}, {"sources": [{"publisher": "鎌倉市", "title": "t", "page": "p", "license": "CC-BY-4.0"}]})
    new = manifest({"base/a": "1"}, {"events/a": "1", "events/c": "3"})
    assert publish.changes(old, new, "eventTiles") == (["events/c"], ["events/b"])


def test_publish_keeps_last_weeks_events_when_they_failed():
    """F-6b."""
    sources = [{"publisher": "鎌倉市", "title": "t", "page": "p", "license": "CC-BY-4.0"}]
    old = manifest({"base/a": "1"}, {"events/a": "1"}, {"sources": sources, "isjFiles": ["x"]})
    kept = publish.keep_events(old, manifest({"base/a": "1"}, events={"failed": "down"}))
    assert kept["eventTiles"] == {"events/a": "1"} and kept["events"]["sources"] == sources and kept["events"]["failed"] == "down"
    assert publish.changes(old, kept, "eventTiles") == ([], [])


def test_the_license_names_the_lists_and_the_isj_files():
    """F-19."""
    m = manifest({}, {"events/a": "1"}, {"sources": [{"publisher": "鎌倉市", "title": "鎌倉市イベント一覧", "page": "https://cat.example/dataset/x", "license": "CC-BY-4.0"}], "isjFiles": ["大字・町丁目位置参照情報　国土交通省（2025年、14000-19.0b.zip）"]})
    text = publish.license_text(m)
    assert "鎌倉市「鎌倉市イベント一覧」 https://cat.example/dataset/x (CC-BY-4.0)" in text and "14000-19.0b.zip" in text
    assert "events layer" not in publish.license_text(manifest({}))


def test_the_summary_for_the_operator():
    """F-21, F-22."""
    text = publish.summary(manifest({}, {}, {"events": 3, "tiles": 2, "new": ["https://city.example/events.csv"], "datasets": {"https://city.example/events.csv": {"read": 7, "kept": 3, "kind": 1}}, "words": {"kept:祭": 2}, "isj": {"next": {"gaiku": "25.0a"}}, "errors": []}))
    assert "催し 3 件・タイル 2 枚" in text and "新しく見つかった" in text and "https://city.example/events.csv: 3・7" in text and "25.0a" in text
    assert "作れませんでした" in publish.summary(manifest({}, events={"failed": "down"}))
    assert publish.summary(manifest({})) is None


def test_a_csv_unchanged_for_more_than_a_year_is_not_fetched():
    """F-2: a past year's list has no event in the next 30 days."""
    old = {**PKG, "resources": [
        {"url": "https://city.example/2024.csv", "format": "CSV", "last_modified": "2024-03-31T00:00:00"},
        {"url": "https://city.example/2026.csv", "format": "CSV", "last_modified": "2026-04-01T09:00:00.123"},
        {"url": "https://city.example/undated.csv", "format": "CSV"},
    ]}
    found = ev.discover(CONFIG["catalogs"][0], lambda *a, **k: ckan([old]), TODAY)
    assert [d.url for d in found] == ["https://city.example/2026.csv", "https://city.example/undated.csv"]


def test_development_reads_only_its_prefectures_lists():
    # Development narrows the lists to its extract's prefectures by their publishers; production reads all.
    assert ev.in_prefectures("東京都足立区", {8, 13, 14})
    assert not ev.in_prefectures("大阪府大阪市", {8, 13, 14})
    assert not ev.in_prefectures("", {13}), "a list whose publisher names no prefecture is left out"
    assert ev.in_prefectures("大阪府大阪市", None)
