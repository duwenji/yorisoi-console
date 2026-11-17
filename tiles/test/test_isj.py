"""isj.py: addresses to points and areas with the 位置参照情報 (platform REQ-LOCAL-EVENTS F-13, F-15, F-16)."""

import io
import zipfile

import isj

OAZA_HEADER = "都道府県コード,都道府県名,市区町村コード,市区町村名,大字町丁目コード,大字町丁目名,緯度,経度,原典資料コード,大字・字・丁目区分コード\n"
GAIKU_HEADER = "都道府県名,市区町村名,大字・丁目名,小字・通称名,街区符号・地番,座標系番号,Ｘ座標,Ｙ座標,緯度,経度,住居表示フラグ,代表フラグ,更新前履歴フラグ,更新後履歴フラグ\n"


def zipped(name: str, text: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(name, text.encode("cp932"))
    return buf.getvalue()


OAZA = zipped("46000-19.0b/46_2025.csv", OAZA_HEADER + "\n".join([
    "46,鹿児島県,46214,垂水市,462140001000,本町,31.489650,130.698157,0,1",
    "46,鹿児島県,46214,垂水市,462140005000,海潟,31.533897,130.754483,0,1",
    "46,鹿児島県,46214,垂水市,462140009000,田神,31.502109,130.756756,0,1",
    "46,鹿児島県,46201,鹿児島市,462010001001,荒田一丁目,31.577000,130.550000,0,3",
]) + "\n")
GAIKU = zipped("46_2025.csv", GAIKU_HEADER + "\n".join([
    "鹿児島県,垂水市,本町,,57,2,0,0,31.489773,130.700074,0,1,0,0",
    "鹿児島県,垂水市,海潟,,643,2,0,0,31.529510,130.698936,0,1,0,0",
    "鹿児島県,垂水市,田神,,3000,2,0,0,31.485525,130.701174,0,1,0,0",
    "鹿児島県,垂水市,田神,中須,3465,2,0,0,31.494632,130.701292,0,1,0,0",
    "鹿児島県,鹿児島市,荒田一丁目,,5,2,0,0,31.577742,130.550186,1,1,0,1",
]) + "\n")
PREF = isj.read(46, GAIKU, OAZA)


def test_spellings_come_together():
    assert isj.normalize("鹿児島県垂水市本町５７番地") == "鹿児島県垂水市本町57"
    assert isj.normalize("荒田一丁目５番３号") == "荒田1丁目5-3"
    assert isj.normalize("田神３６９８番地の２") == "田神3698-2"
    assert isj.normalize("平野４－６－１") == "平野4-6-1"
    assert isj.kanji_to_int("二十三") == 23 and isj.kanji_to_int("二〇三五") == 2035


def test_a_municipality_code_gets_its_check_digit():
    assert isj.check_digit("46214") == "4"
    assert isj.check_digit("13108") == "3"


def test_an_address_to_the_lot_or_block_is_a_point():
    """AC-4 (F-15)."""
    for a in ("鹿児島県垂水市海潟643-6", "垂水市本町５７", "鹿児島県垂水市田神3000番地", "鹿児島県鹿児島市荒田一丁目5-3", "鹿児島県鹿児島市荒田1-5-3"):
        m = PREF.locate(a)
        assert m is not None and m.precision == "point", a
    assert PREF.locate("鹿児島県垂水市海潟643-6").area == "垂水市海潟"
    assert PREF.locate("鹿児島県垂水市田神字中須3465").precision == "point"


def test_an_address_to_the_oaza_only_is_an_area():
    """AC-4 (F-15): outside the city planning area, or without the number."""
    m = PREF.locate("鹿児島県垂水市田神3698番地")
    assert (m.precision, m.area, m.lat, m.lon) == ("area", "垂水市田神", 31.502109, 130.756756)
    assert PREF.locate("垂水市本町").precision == "area"


def test_an_address_to_the_municipality_only_or_elsewhere_is_no_match():
    """AC-4 (F-15)."""
    assert PREF.locate("鹿児島県垂水市") is None
    assert PREF.locate("鹿児島県霧島市国分中央1-1") is None
    assert PREF.locate("鹿児島県垂水市海潟643", code5="46201") is None


def test_the_municipality_from_its_code_when_the_address_leaves_it_out():
    assert PREF.locate("本町57", code5="46214").precision == "point"


def test_the_bounds_of_a_municipality_are_widened_by_2_km():
    s, w, n, e = PREF.city_bounds("46214")
    assert s < 31.48965 - 0.017 and n > 31.533897 + 0.017 and w < 130.698157 and e > 130.756756
    assert PREF.city_bounds("99999") is None


def test_the_prefecture_of_an_address():
    assert isj.prefecture_of("鹿児島県垂水市") == 46
    assert isj.prefecture_of("東京都江東区") == 13
    assert isj.prefecture_of("垂水市") is None
    assert isj.data_year(OAZA) == "2025"
