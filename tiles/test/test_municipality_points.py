"""municipality_points.py: the representative points the apps find their municipality with (platform ADR-AGENT A-14)."""

import events as ev
import isj
import municipality_points as mp
from test_isj import OAZA


def test_each_point_has_the_code_with_its_check_digit_and_the_name_with_the_prefecture():
    text = mp.csv_text(isj.read(46, None, OAZA))
    lines = text.splitlines()
    assert lines[0] == "code,name,lat,lon"
    assert lines[1] == "462144,鹿児島県垂水市,31.48965,130.69816"
    assert "462012,鹿児島県鹿児島市,31.57700,130.55000" in lines
    assert len(lines) == 5 and text.endswith("\n")


def test_a_prefecture_that_cannot_be_had_is_left_out(tmp_path):
    def get(url, **_):
        return ev.Response(200, OAZA) if "/46000-" in url else ev.Response(503)

    store = ev.IsjStore({"gaiku": "24.0a", "oaza": "19.0b"}, lambda k: None, lambda k, b: None, get)
    report = mp.write(tmp_path, store, range(45, 47))
    assert report["made"] == ["46"] and "45" in report["failed"]
    assert (tmp_path / "municipality-points" / "46.csv").read_text(encoding="utf-8").startswith("code,name,lat,lon\n462144,")
    assert not (tmp_path / "municipality-points" / "45.csv").exists()
    assert not (tmp_path / "municipality-points" / "index.json").exists(), "last week's whole index stays"


def test_the_index_gives_each_prefecture_s_range_widened_by_5_km(tmp_path):
    import json

    store = ev.IsjStore({"gaiku": "24.0a", "oaza": "19.0b"}, lambda k: None, lambda k, b: None, lambda url, **_: ev.Response(200, OAZA))
    report = mp.write(tmp_path, store, range(46, 47))
    assert report["index"]
    index = json.loads((tmp_path / "municipality-points" / "index.json").read_text(encoding="utf-8"))
    # The points run from 31.48965 to 31.577 north and 130.55 to 130.756756 east.
    assert index == {"version": 1, "prefectures": {"46": [31.44, 130.5, 31.627, 130.807]}}
