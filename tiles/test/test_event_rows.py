"""event_rows.py: the event lists' columns, dates, times and which rows stay (platform REQ-LOCAL-EVENTS)."""

from datetime import date

import event_rows as er

WORDS = er.Words(exclude=["講座", "研修", "相談", "検診", "説明会"], keep=["祭", "まつり", "朝市", "展示", "ライトアップ"])

NEW = (
    "全国地方公共団体コード,ID,地方公共団体名,イベント名,開始日,終了日,開始時間,終了時間,概要,イベント種類,"
    "定員,参加申込方法,Web開催,場所名称,所在地_連結表記,緯度,経度,URL\n"
)
OLD = "都道府県コード又は市区町村コード,NO,都道府県名,市区町村名,イベント名,開始日,終了日,開始時間,場所名称,住所,緯度,経度,URL\n"


def row(**values) -> er.Row:
    return er.Row(values)


def test_both_versions_of_the_columns_are_read_in_utf8_and_shift_jis():
    new = er.read_csv((NEW + "131083,KK1,東京都江東区,木場公園の朝市,2026-11-21,2026-11-21,09:00,12:00,毎月の朝市,,,,,木場公園,東京都江東区平野4-6-1,35.67,139.80,\n").encode("utf-8-sig"))
    assert new.has_required and new.rows[0].get("address") == "東京都江東区平野4-6-1" and new.rows[0].has_id_column
    old = er.read_csv((OLD + "462144,3,鹿児島県,垂水市,かんぱち祭り,2026-05-03,2026-05-03,,海潟漁港内,鹿児島県垂水市海潟643-6,,,\n").encode("cp932"))
    r = old.rows[0]
    assert old.has_required and r.get("code") == "462144" and r.get("address") == "鹿児島県垂水市海潟643-6" and r.get("city") == "垂水市"
    assert not r.has_id_column


def test_a_csv_without_the_required_columns_is_not_an_event_list():
    assert not er.read_csv("名称,住所\n公園,東京都\n".encode()).has_required
    assert not er.read_csv(b"").has_required


def test_dates_are_read_only_to_the_day():
    """AC-2 (F-8, D-7)."""
    assert er.parse_date("2025/9/3") == date(2025, 9, 3)
    assert er.parse_date("２０２６年１２月１日") == date(2026, 12, 1)
    assert er.parse_date("2026-11-21") == date(2026, 11, 21)
    assert er.parse_date("2026-11-21 00:00:00") == date(2026, 11, 21)
    assert er.parse_date("2026/1/5(月)") == date(2026, 1, 5)
    for vague in ("4月下旬", "11月第１日曜日", "毎年8月", "2026年11月", "", "2026-02-30"):
        assert er.parse_date(vague) is None, vague


def test_the_days_of_a_row():
    assert er.dates(row(start_date="2026-11-21", end_date="")) == (date(2026, 11, 21), date(2026, 11, 21))
    assert er.dates(row(start_date="2026-11-21", end_date="2026-11-23")) == (date(2026, 11, 21), date(2026, 11, 23))
    assert er.dates(row(start_date="2026-11-21", end_date="2026-11-20")) is None
    assert er.dates(row(start_date="2026-01-01", end_date="2026-03-01")) is None  # more than 31 days
    assert er.dates(row(start_date="4月下旬", end_date="5月上旬")) is None


def test_times():
    """AC-2 (F-9)."""
    assert er.parse_time("9:00") == "09:00"
    assert er.parse_time("14:35:00") == "14:35"
    assert er.parse_time("0.75") == "18:00"
    assert er.parse_time("１０：００") == "10:00"
    assert er.parse_time("午前") is None
    assert er.parse_time("25:00") is None


def test_lectures_consultations_and_events_to_apply_for_are_left_out():
    """AC-3 (F-10)."""
    assert er.judge(row(name="女性のための起業入門講座（第1回）"), WORDS) == (False, "exclude:講座")
    assert er.judge(row(name="仕事と介護の両立研修"), WORDS) == (False, "exclude:研修")
    assert er.judge(row(name="法律相談会"), WORDS) == (False, "exclude:相談")
    assert er.judge(row(name="親子まつり", capacity="30"), WORDS) == (False, "capacity")
    assert er.judge(row(name="親子まつり", apply="電話で申込み"), WORDS) == (False, "apply")
    assert er.judge(row(name="オンライン展示", web="有"), WORDS) == (False, "web")
    assert er.judge(row(name="区民まつり", status="中止"), WORDS) == (False, "status")


def test_festivals_markets_and_exhibitions_stay():
    """AC-3 (F-11)."""
    assert er.judge(row(name="かんぱち祭り"), WORDS) == (True, "kept:祭")
    assert er.judge(row(name="木場公園の朝市", capacity="なし", apply="不要"), WORDS) == (True, "kept:朝市")
    assert er.judge(row(name="郷土資料", kind="展示"), WORDS) == (True, "kept:展示")
    assert er.judge(row(name="秋の夜", keyword="ライトアップ;紅葉"), WORDS) == (True, "kept:ライトアップ")


def test_a_row_with_no_word_to_keep_is_left_out():
    assert er.judge(row(name="区役所の窓口の休み"), WORDS) == (False, "no_keep_word")


def test_the_english_column_names_are_read_as_the_standard_ones():
    """F-3: some lists (BODIK's export) name the same items in English."""
    text = (
        '"prefectures_code","no","prefecture_name","municipality_name","name","event_fields","start_date","end_date","start_time",'
        '"end_time","description","location_name","address","latitude","longitude","capacity","application_howto","url"\n'
        '282197,1,兵庫県,三田市,三田まつり,まつり,令和8年8月1日,,18:00:00,21:00:00,花火があがります,三田駅前,兵庫県三田市駅前町,34.89,135.22,,,https://example.jp\n'
    )
    t = er.read_csv(text.encode("utf-8"))
    r = t.rows[0]
    assert t.has_required and not r.has_id_column
    assert (r.get("name"), r.get("venue"), r.get("address"), r.get("code"), r.get("lat"), r.get("city")) == ("三田まつり", "三田駅前", "兵庫県三田市駅前町", "282197", "34.89", "三田市")
    assert er.dates(r) == (date(2026, 8, 1), date(2026, 8, 1))


def test_other_spellings_of_the_name_and_the_venue():
    t = er.read_csv("イベント名称,開始日,終了日,場所\n水の祭典,2026/8/3,2026/8/3,河川敷\n".encode("cp932"))
    assert t.has_required and (t.rows[0].get("name"), t.rows[0].get("venue")) == ("水の祭典", "河川敷")


def test_japanese_era_dates():
    assert er.parse_date("令和7年7月29日") == date(2025, 7, 29)
    assert er.parse_date("令和元年5月1日") == date(2019, 5, 1)
    assert er.parse_date("平成31年4月30日") == date(2019, 4, 30)
    assert er.parse_date("令和7年7月") is None
