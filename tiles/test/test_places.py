"""places.py: the towns' readings in the base tiles (platform API-SPOT-TILES「町名の読み」, ADR-PLACE-READINGS)."""

import io
import zipfile

import pytest

import events as ev
import isj
import places as pl
from test_isj import OAZA_HEADER, zipped

BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"


def encode(lat: float, lon: float) -> str:
    """A geohash of 5 characters (the same as make_tiles.encode, which needs osmium)."""
    la, lo, out, ch, bits, even = [-90.0, 90.0], [-180.0, 180.0], "", 0, 0, True
    while len(out) < 5:
        r, v = (lo, lon) if even else (la, lat)
        mid = (r[0] + r[1]) / 2
        ch = ch * 2 + (v >= mid)
        r[v < mid] = mid
        even, bits = not even, bits + 1
        if bits == 5:
            out, ch, bits = out + BASE32[ch], 0, 0
    return out


def ken_all(*rows: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        info = zipfile.ZipInfo("utf_ken_all.csv", date_time=(2026, 10, 23, 0, 0, 0))
        z.writestr(info, "\n".join(rows).encode("utf-8"))
    return buf.getvalue()


def row(code: str, kana: str, town: str, city: str = "足立区") -> str:
    return f'{code},"120  ","1200001","トウキョウト","アダチク","{kana}","東京都","{city}","{town}",0,0,1,0,0,0'


# Kita-Ayase: 大谷田 (5 丁目), 谷中, 加平; a 本町 (skipped) and 東 (one character); 扇町 with no postal line.
OAZA = zipped("13000-19.0b/13_2025.csv", OAZA_HEADER + "\n".join([
    "13,東京都,13121,足立区,131210001001,大谷田一丁目,35.778540,139.846903,0,3",
    "13,東京都,13121,足立区,131210001002,大谷田二丁目,35.782465,139.845017,0,3",
    "13,東京都,13121,足立区,131210002001,谷中一丁目,35.772490,139.832129,0,3",
    "13,東京都,13121,足立区,131210003001,加平一丁目,35.775000,139.828000,0,3",
    "13,東京都,13121,足立区,131210004000,本町,35.770000,139.830000,0,1",
    "13,東京都,13121,足立区,131210005000,東,35.771000,139.831000,0,1",
    "13,東京都,13121,足立区,131210006000,扇町,35.765000,139.770000,0,1",
]) + "\n")
KEN_ALL = ken_all(
    row("13121", "イカニケイサイガナイバアイ", "以下に掲載がない場合"),
    row("13121", "オオヤタ", "大谷田"),
    row("13121", "ヤナカ", "谷中"),
    row("13121", "カヘイ", "加平"),
    row("13121", "ホンチョウ", "本町"),
    row("13121", "ヒガシ", "東"),
)
KITA_AYASE = "xn77w"


def test_readings_in_hiragana_without_the_lines_that_are_not_towns():
    table = pl.readings(ken_all(
        row("13121", "オオヤタ", "大谷田"),
        row("13121", "イカニケイサイガナイバアイ", "以下に掲載がない場合"),
        row("13361", "トシマムライチエン", "利島村一円", "利島村"),
        row("01101", "オオドオリニシ（１−１９チョウメ）", "大通西（１〜１９丁目）", "札幌市中央区"),
        row("01101", "キタ１ジョウニシ", "北一条西", "札幌市中央区"),
    ))
    assert table[("13121", "大谷田")] == {"おおやた"}
    assert table[("01101", "大通西")] == {"おおどおりにし"}, "the bracket is left out"
    assert ("01101", "北一条西") not in table, "a reading with a digit is not a reading"
    assert not any(t.startswith("以下") or t.endswith("一円") for _, t in table)


def test_a_town_is_its_oaza_without_the_chome():
    assert pl.town_of("大谷田一丁目") == "大谷田"
    assert pl.town_of("大通西１９丁目") == "大通西"
    assert pl.town_of("大字上田") == "上田"
    assert pl.town_of("十二丁目") == "十二丁目", "a name that is only a 丁目 stays"
    assert pl.hiragana("オオヤタ") == "おおやた" and pl.hiragana("ｵｵﾔﾀ") == "おおやた"
    assert pl.hiragana("ヴィラ・ヒルズ") is None


def test_towns_with_one_reading_and_what_is_left_out():
    report = pl.Report()
    towns = pl.towns([isj.read(13, None, OAZA)], pl.readings(KEN_ALL), report)
    assert {t.name: t.reading for t in towns} == {"大谷田": "おおやた", "谷中": "やなか", "加平": "かへい"}
    assert len(next(t for t in towns if t.name == "大谷田").points) == 2
    assert report.as_dict() == {"towns": 3, "unmatched": 1, "ambiguous": 0, "skipped": 2}


def test_a_town_read_two_ways_is_left_out():
    report = pl.Report()
    table = pl.readings(ken_all(row("13121", "オオヤタ", "大谷田"), row("13121", "オオヤダ", "大谷田")))
    assert pl.towns([isj.read(13, None, OAZA)], table, report) == []
    assert report.ambiguous == 1


def test_a_town_goes_in_the_tiles_within_1_km():
    # The middle of the cell of 大谷田: about 2.4 km from its north and south edges, 2 km from the others.
    south = (35.7788 + 90) // pl.CELL_LAT * pl.CELL_LAT - 90
    west = (139.8413 + 180) // pl.CELL_LON * pl.CELL_LON - 180
    lon = west + pl.CELL_LON / 2
    assert pl.cells_near(south + pl.CELL_LAT / 2, lon, encode) == {KITA_AYASE}
    north_cell = encode(south + pl.CELL_LAT * 1.5, lon)
    # 500 m from the north edge, the cell beyond is reached; 1.5 km from it, it isn't.
    assert pl.cells_near(south + pl.CELL_LAT - 500 / pl.M_PER_DEG, lon, encode) == {KITA_AYASE, north_cell}
    assert pl.cells_near(south + pl.CELL_LAT - 1500 / pl.M_PER_DEG, lon, encode) == {KITA_AYASE}


def test_each_tile_s_places_in_the_order_of_the_names():
    tiles = pl.by_tile(pl.towns([isj.read(13, None, OAZA)], pl.readings(KEN_ALL)), encode)
    assert tiles[KITA_AYASE] == [
        {"name": "加平", "reading": "かへい"}, {"name": "大谷田", "reading": "おおやた"}, {"name": "谷中", "reading": "やなか"},
    ]


def test_a_name_read_two_ways_in_one_tile_is_left_out_of_it():
    towns = [pl.Town("新宿", "にいじゅく", [(35.7795, 139.8420)]), pl.Town("新宿", "しんじゅく", [(35.7796, 139.8421)]), pl.Town("大谷田", "おおやた", [(35.7795, 139.8420)])]
    assert pl.by_tile(towns, encode)[KITA_AYASE] == [{"name": "大谷田", "reading": "おおやた"}]


def store(get):
    return ev.IsjStore({"gaiku": "24.0a", "oaza": "19.0b"}, lambda k: None, lambda k, b: None, get)


def test_collect_keeps_the_postal_code_data_and_reports_the_sources():
    kept = []

    def get(url, **_):
        return ev.Response(200, KEN_ALL if url == pl.KEN_ALL_URL else OAZA)

    tiles, report = pl.collect(store(get), get, lambda: None, kept.append, encode, range(13, 14))
    assert tiles[KITA_AYASE][1] == {"name": "大谷田", "reading": "おおやた"}
    assert kept == [KEN_ALL]
    assert report["towns"] == 3 and report["kenAll"] == "2026-10-23"
    assert report["isjFiles"] == ["大字・町丁目位置参照情報　国土交通省（2025年、13000-19.0b.zip）"]


def test_collect_uses_the_kept_postal_code_data_when_it_cannot_be_had():
    def get(url, **_):
        return ev.Response(503) if url == pl.KEN_ALL_URL else ev.Response(200, OAZA)

    tiles, _ = pl.collect(store(get), get, lambda: KEN_ALL, lambda b: None, encode, range(13, 14))
    assert KITA_AYASE in tiles
    with pytest.raises(IOError):
        pl.collect(store(get), get, lambda: None, lambda b: None, encode, range(13, 14))


def test_collect_fails_when_a_prefecture_cannot_be_had():
    def get(url, **_):
        return ev.Response(200, KEN_ALL) if url == pl.KEN_ALL_URL else ev.Response(503)

    with pytest.raises(IOError):
        pl.collect(store(get), get, lambda: None, lambda b: None, encode, range(13, 14))
