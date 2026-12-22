"""boards.py: the information boards' texts for the refs layer (platform REQ-SPOT-REFERENCES F-28)."""

import boards as bd

TEXT = "この橋は関東大震災の復興事業として昭和五年に架けられたもので、当時の姿を今に伝えています。"


def board(key: str, lat: float, lon: float, **tags) -> bd.Board:
    return bd.Board(key, lat, lon, {"tourism": "information", "information": "board", **tags})


def test_a_board_is_one_with_a_text():
    assert bd.is_board({"tourism": "information", "information": "board", "inscription": "x"})
    assert bd.is_board({"tourism": "information", "information": "board", "description": "x"})
    assert not bd.is_board({"tourism": "information", "information": "board"})
    assert not bd.is_board({"tourism": "information", "information": "office", "description": "x"})


def test_the_text_is_the_inscription_tidied_else_the_description_and_a_short_one_is_none():
    assert bd.text_of({"inscription": "  " + TEXT.replace("、", "、\n") + "  "}) == TEXT
    assert bd.text_of({"description": TEXT}) == TEXT
    assert bd.text_of({"inscription": TEXT, "description": "ほかの文。"}) == TEXT
    assert bd.text_of({"inscription": "昭和五年架橋。"}) is None
    # Cut at the last sentence's end within 300.
    long = "".join(f"{i}番目の文は、説明板に書かれた長い説明の一部です。" for i in range(20))
    out = bd.text_of({"inscription": long})
    assert out is not None and len(out) <= 300 and out.endswith("。") and long.startswith(out)


def test_a_board_goes_to_the_nearest_spot_within_50_m_and_a_spot_keeps_the_longest():
    spots = [("node/1", 35.0, 139.0), ("node/2", 35.0003, 139.0), ("way/3", 35.01, 139.01)]
    boards = [
        board("node/10", 35.0001, 139.0, name="橋の由来", inscription=TEXT),  # 11 m from node/1, 22 m from node/2
        board("node/11", 35.00031, 139.0, inscription=TEXT[:-1] + "と言われています。"),  # node/2's
        board("node/12", 35.0002, 139.0, inscription=TEXT[:40] + "。"),  # also node/2's, but shorter
        board("node/13", 35.005, 139.005, inscription=TEXT),  # none within 50 m
        board("node/14", 35.0, 139.0, inscription="短い。"),
    ]
    out, report = bd.attach(boards, spots, "2026-12-21")
    assert set(out) == {"node/1", "node/2"}
    assert out["node/1"] == [{
        "source": "osm-board", "part": "summary", "text": TEXT, "title": "橋の由来", "publisher": "OpenStreetMap",
        "url": "https://www.openstreetmap.org/node/10", "license": "ODbL-1.0", "retrieved": "2026-12-21",
    }]
    assert out["node/2"][0]["url"].endswith("/node/11") and out["node/2"][0]["title"] == "説明板"
    assert report.as_dict() == {"boards": 5, "attached": 3, "noSpot": 1, "short": 1}
