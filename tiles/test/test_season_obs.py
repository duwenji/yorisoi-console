"""season_obs.py: the season's observations from JMA's public data (platform ADR-AGENT A-27, A-28)."""

import json
import os
from datetime import datetime, timezone
from pathlib import Path

import season_obs as so

JMA = Path(__file__).with_name("jma")
VGSK50 = (JMA / "vgsk50.xml").read_bytes()
VGSK55 = (JMA / "vgsk55.xml").read_bytes()
U50 = "https://www.data.jma.go.jp/developer/xml/data/20261121212302_0_VGSK50_180000.xml"
U55 = "https://www.data.jma.go.jp/developer/xml/data/20261120024742_0_VGSK55_290000.xml"
FEED = f"""<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><title>季節観測</title><link type="application/xml" href="{U50}"/></entry>
  <entry><title>生物季節観測</title><link type="application/xml" href="{U55}"/></entry>
  <entry><title>地方海上予報</title><link type="application/xml" href="https://www.data.jma.go.jp/developer/xml/data/x_0_VPCY51_471000.xml"/></entry>
</feed>""".encode()
SNOW_CAP = """<table class="data">
<tr class="mtx"><th>山岳名</th><th>初冠雪日</th><th>最新の積雪状況</th></tr>
<tr class="mtx"><td>白山（ハクサン）</td><td>2026年10月28日</td><td class="ov150"></td></tr><tr class="mtx"><td>伊吹山（イブキヤマ）</td><td>--</td><td class="none">積雪なし</td></tr>
<tr class="mtx"><td>鷲峰山（ジュウボウザン）</td><td><span style="color:red;">2026年11月20日</span></td><td></td></tr>
</table>
<table class="data"><tr><td>白山(ハクサン)</td><td>金沢</td><td>伊吹山(イブキヤマ)</td><td>彦根</td></tr><tr><td>鷲峰山(ジュウボウザン)</td><td>鳥取</td></tr></table>""".encode()
POINTS = "code,name,lat,lon\n182010,福井県福井市,36.06,136.22\n183822,福井県今立郡池田町,35.89,136.34\n"
NOW = datetime(2026, 11, 22, 3, tzinfo=timezone.utc)


def server(calls):
    def get(url, last_modified=None):
        calls.append(url)
        if url == so.FEED:
            return so.Fetched(200, FEED, "Sat, 21 Nov 2026 21:23:01 GMT")
        if url == so.SNOW_CAP:
            return so.Fetched(200, SNOW_CAP)
        return {U50: so.Fetched(200, VGSK50), U55: so.Fetched(200, VGSK55)}.get(url, so.Fetched(404))

    return get


def places():
    return so.Places(lambda pref: POINTS if pref == "18" else None)


def test_a_telegram_gives_the_station_the_date_and_the_differences():
    event, info_type, [o] = so.telegram(VGSK50, U50)
    assert (event, info_type) == ("20261122062000_初雪", "発表")
    assert o == {"kind": "first-snow", "date": "2026-11-22", "place": "福井地方気象台", "prefecture": "18", "fromNormal": -11, "fromLastYear": -11, "source": U50, "_location": "福井市豊島"}
    _, _, [p] = so.telegram(VGSK55, U55)
    assert (p["kind"], p["name"], p["prefecture"], p["fromNormal"], p["fromLastYear"]) == ("phenology", "かえでの紅葉日", "29", -1, 6)


def test_the_snow_caps_come_with_their_watching_station_s_prefecture():
    caps = so.snow_caps(SNOW_CAP)
    assert [(c["name"], c["date"], c["prefecture"]) for c in caps] == [("白山", "2026-10-28", "17"), ("鷲峰山", "2026-11-20", "31")]


def test_a_station_s_address_gives_its_municipality():
    p = places()
    assert p.code("18", "福井市豊島") == "182010"
    assert p.code("18", "池田町稲荷") == "183822", "an address may leave out the 郡"
    assert p.code("29", "奈良市東紀寺町") is None


def test_a_run_writes_the_season_and_never_fetches_a_telegram_again():
    calls = []
    state, changed, errors = so.run({}, server(calls), places(), NOW)
    assert errors == []
    doc = changed["2027"]
    assert doc["attribution"].startswith("出典：気象庁ホームページ")
    kinds = sorted((o["kind"], o["place"]) for o in doc["observations"])
    assert kinds == [("first-snow", "福井地方気象台"), ("phenology", "奈良地方気象台"), ("snow-cap", "白山"), ("snow-cap", "鷲峰山")]
    assert next(o for o in doc["observations"] if o["kind"] == "first-snow")["municipality"] == "182010"
    assert all("_location" not in o for o in doc["observations"])

    calls.clear()
    state, changed, _ = so.run(json.loads(json.dumps(state)), server(calls), places(), NOW.replace(hour=4))
    assert calls == [so.FEED], "the telegrams are not fetched again, the snow caps once a day"
    assert changed == {}


def test_a_cancelling_telegram_takes_the_first_one_away():
    state, _, _ = so.run({}, server([]), places(), NOW)
    cancel = VGSK50.replace(b"<InfoType>\xe7\x99\xba\xe8\xa1\xa8</InfoType>", "<InfoType>取消</InfoType>".encode())
    u = U50.replace("20261121212302", "20261121230000")
    feed = FEED.replace(U50.encode(), u.encode())

    def get(url, last_modified=None):
        return so.Fetched(200, feed) if url == so.FEED else so.Fetched(200, cancel) if url == u else so.Fetched(404)

    _, changed, _ = so.run(state, get, places(), NOW.replace(hour=4))
    assert [o["kind"] for o in changed["2027"]["observations"] if o["kind"] == "first-snow"] == []


def test_the_file_meets_the_platform_schema():
    schema_path = os.environ.get("SEASON_OBS_SCHEMA")
    if not schema_path:
        return
    import jsonschema

    _, changed, _ = so.run({}, server([]), places(), NOW)
    schema = json.loads(Path(schema_path).read_text(encoding="utf-8"))
    jsonschema.Draft202012Validator(schema, format_checker=jsonschema.FormatChecker()).validate(changed["2027"])


def test_the_season_runs_from_august():
    from datetime import date

    assert so.season_of(date(2026, 8, 1)) == "2027"
    assert so.season_of(date(2027, 7, 31)) == "2027"
