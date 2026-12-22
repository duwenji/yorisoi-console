"""municipal.py with a stand-in for the catalogs and the municipalities' servers (platform REQ-SPOT-REFERENCES F-6〜F-10)."""

import json
import urllib.parse
from datetime import date

import events as ev
import municipal as mu

CATALOG = {"name": "BODIK", "api": "https://cat.example/api/3/action/package_search"}
TODAY = date(2026, 12, 13)

# The current version's columns (所在地_連結表記) and an older one's (住所, 名称通称), as the catalogs have them.
HERITAGE = """全国地方公共団体コード,ID,地方公共団体名,名称,名称_カナ,名称_通称,文化財分類,種類,所在地_連結表記,緯度,経度,電話番号,概要,説明
472140,1,沖縄県南風原町,Shrine,シュライン,,町指定有形文化財,建造物,沖縄県南風原町字兼城,35.3191,139.5507,098-889-4415,琉球王府時代に建てられた拝所。,琉球王府の時代に村の人々が五穀豊穣を祈った拝所で、今も旧暦の行事が続く。問い合わせは 098-889-4415 か bunka@town.example.jp まで。
472140,2,沖縄県南風原町,雪ノ下,ゆきのした,,町指定史跡,遺跡,,35.3230,139.5490,,,雪ノ下と呼ばれた土地に残る古い石垣で、村の境を示したと伝わる遺構である。
472140,3,沖縄県南風原町,位置のない碑,,,町指定史跡,遺跡,,,,,,どこにあるかの分からない碑だが、説明だけは三十字を超えるだけ書いてある行である。
472140,4,沖縄県南風原町,短い,,,町指定史跡,遺跡,,35.3190,139.5506,,,短い説明。
"""
TOURISM = """都道府県コード又は市区町村コード,NO,都道府県名,市区町村名,名称,名称_カナ,住所,緯度,経度,説明
472140,1,沖縄県,南風原町,Shrine,シュライン,沖縄県南風原町,139.5506,35.3190,村の祭りの中心となる拝所;旧暦の八月には綱引きが行われ、多くの人でにぎわう。
"""
# The standard 公園一覧 (F-27): its size with a comma and its opening as a date; a small one with nothing to tell.
PARK = """都道府県コード又は市区町村コード,NO,都道府県名,市区町村名,名称,名称_カナ,所在地_連結表記,緯度,経度,種別,面積[㎡],開設年月日,説明
472140,1,沖縄県,南風原町,Park,パーク,,35.3200,139.5490,近隣公園,"12,000.4",1931-04-01,川沿いの桜並木で知られる。
472140,2,沖縄県,南風原町,小さな広場,,,35.3,139.5,街区公園,300,,
"""
NOT_A_LIST = "年度,件数\n2025,3\n"


def pkg(name, title, csv_url, license_id="cc-by-40-intl", license_title="Creative Commons Attribution 4.0 International"):
    return {
        "id": name, "name": name, "title": title, "license_id": license_id, "license_title": license_title,
        "organization": {"title": "南風原町"}, "resources": [{"url": csv_url, "format": "CSV"}],
    }


PACKAGES = {
    "文化財": [pkg("haebaru-heritage", "文化財一覧", "https://town.example/heritage.csv"),
            pkg("haebaru-stats", "文化財の件数", "https://town.example/stats.csv"),
            pkg("haebaru-other", "文化財一覧（その他）", "https://town.example/other.csv", "other-at", "Other (Attribution)")],
    "観光施設": [pkg("haebaru-tourism", "観光施設一覧", "https://town.example/tourism.csv", "cc-by-21-jp", "Creative Commons Attribution 2.1 JP"),
             pkg("haebaru-nc", "観光施設一覧（非営利）", "https://town.example/nc.csv", "cc-by-nc", "Creative Commons Non-Commercial")],
    "公園": [pkg("haebaru-park", "公園一覧", "https://town.example/park.csv")],
}
FILES = {"heritage.csv": HERITAGE, "stats.csv": NOT_A_LIST, "other.csv": HERITAGE, "tourism.csv": TOURISM, "nc.csv": TOURISM, "park.csv": PARK}


class Server:
    def __init__(self, files=None, down=()):
        self.files, self.down = dict(files or FILES), set(down)
        self.asked: list[tuple[str, str | None]] = []

    def __call__(self, url, etag=None, last_modified=None, method="GET"):
        self.asked.append((url, etag))
        parts = urllib.parse.urlsplit(url)
        if parts.netloc == "cat.example":
            q = urllib.parse.parse_qs(parts.query)["q"][0].removeprefix("title:")
            found = PACKAGES.get(q, [])
            return ev.Response(200, json.dumps({"result": {"count": len(found), "results": found}}).encode())
        name = parts.path.rsplit("/", 1)[-1]
        if name in self.down:
            return ev.Response(503)
        text = self.files[name]
        tag = f'"{hash(text)}"'
        if etag == tag:
            return ev.Response(304)
        return ev.Response(200, text.encode("cp932") if name == "tourism.csv" else text.encode("utf-8"), tag)


SPOTS = [("node/1", 35.3190, 139.5506, mu.spot_keys({"name": "Shrine"})), ("node/100", 35.3200, 139.5490, mu.spot_keys({"name": "雪ノ下"}))]


def collected(server=None, state=None):
    return mu.collect({"catalogs": [CATALOG]}, state or mu.State(), server or Server(), TODAY)


def test_only_the_lists_with_a_known_cc_by_cc0_or_pdl_are_read():
    c = collected()
    assert sorted(c.state.datasets) == [
        "https://town.example/heritage.csv", "https://town.example/park.csv", "https://town.example/stats.csv", "https://town.example/tourism.csv",
    ]
    assert c.report.skipped["municipal-heritage:license"] == 1 and c.report.skipped["municipal-tourism:license"] == 1
    assert c.report.skipped["municipal-heritage:not_standard"] == 1, "a dataset of counts isn't a list"
    assert mu.license_of({"license_id": "cc-by", "license_title": "Creative Commons Attribution"}) == "CC-BY", "no version to name"
    assert mu.license_of({"license_id": "PDL1.0", "license_title": "Public Data License 1.0"}) == "PDL-1.0"
    assert mu.license_of({"license_id": "cc-by-21-jp", "license_title": "Creative Commons Attribution 2.1 JP"}) == "CC-BY-2.1-JP"
    assert mu.license_of({"license_id": "CC-BY-4.0", "license_title": "クリエイティブ・コモンズ 表示（CC BY）"}) == "CC-BY-4.0"


def test_rows_tie_to_the_one_spot_of_the_same_name_nearby():
    out = mu.match(collected(), SPOTS)
    assert list(out) == ["node/1"]
    heritage, tourism = out["node/1"]
    assert heritage["source"] == "municipal-heritage" and tourism["source"] == "municipal-tourism"
    assert heritage["text"].startswith("町指定有形文化財。琉球王府時代に建てられた拝所。琉球王府の時代に")
    assert heritage["text"].endswith("今も旧暦の行事が続く。"), "the sentence with the phone number and the address is left out"
    assert heritage["publisher"] == "沖縄県南風原町" and heritage["license"] == "CC-BY-4.0"
    assert heritage["url"] == "https://cat.example/dataset/haebaru-heritage" and heritage["title"] == "文化財一覧"
    assert heritage["part"] == "summary" and heritage["retrieved"] == "2026-12-13"
    # The older version's columns, read in Shift_JIS, with its position the wrong way round and `;` for a line break.
    assert tourism["text"] == "村の祭りの中心となる拝所。旧暦の八月には綱引きが行われ、多くの人でにぎわう。"
    assert tourism["publisher"] == "沖縄県南風原町" and tourism["license"] == "CC-BY-2.1-JP"


def test_rows_far_away_without_a_place_or_too_short_aren_t_used():
    c = collected()
    mu.match(c, SPOTS)
    rows = c.report.rows
    assert rows["municipal-heritage:no_spot"] == 1, "雪ノ下 is 330 m from the park of that name"
    assert rows["municipal-heritage:no_position"] == 1 and rows["municipal-heritage:short"] == 1


def test_a_row_near_two_spots_of_its_name_is_left_out():
    twins = SPOTS + [("node/2", 35.3192, 139.5508, mu.spot_keys({"name": "Shrine"}))]
    c = collected()
    assert "node/1" not in mu.match(c, twins)
    assert c.report.rows["municipal-heritage:two_spots"] == 1


def test_the_tags_of_a_link_are_taken_out_and_its_words_kept():
    row = {"description": '古代の道 <a href="https://example.jp/?page=1&id=104" target="blank">東山道武蔵路</a>の跡から見つかった、頭に化仏をいただく銅の観音像。'}
    assert mu.text_of(row, "municipal-tourism") == "古代の道 東山道武蔵路の跡から見つかった、頭に化仏をいただく銅の観音像。"


def test_a_list_with_only_cr_for_its_line_ends_is_read():
    rows = mu.read_rows("名称,緯度,経度,説明\r寺,35.1,139.1,古い寺。\r", "municipal-tourism")
    assert [r["name"] for r in rows] == ["寺"]


def test_names_tie_with_or_without_跡_and_碑():
    assert mu.name_keys("岸和田城跡") == mu.name_keys("岸和田城") == {"岸和田城"}
    assert mu.name_keys("忠魂之碑") == mu.name_keys("忠魂") and mu.name_keys("都立清澄庭園（清澄公園）") == {"清澄庭園"}


def test_an_unchanged_list_isn_t_fetched_again_and_keeps_its_day():
    server = Server()
    first = collected(server)
    later = mu.collect({"catalogs": [CATALOG]}, first.state, server, date(2026, 12, 20))
    lists = [(u, etag) for u, etag in server.asked if u.endswith(("heritage.csv", "tourism.csv"))]
    assert [bool(etag) for _, etag in lists] == [False, False, True, True]
    assert {e["retrieved"] for es in mu.match(later, SPOTS).values() for e in es} == {"2026-12-13"}


def test_a_list_that_can_t_be_fetched_is_used_once_more():
    first = collected()
    again = collected(Server(down={"heritage.csv"}), first.state)
    assert [e["source"] for e in mu.match(again, SPOTS)["node/1"]] == ["municipal-heritage", "municipal-tourism"]
    third = collected(Server(down={"heritage.csv"}), again.state)
    assert [e["source"] for e in mu.match(third, SPOTS)["node/1"]] == ["municipal-tourism"]


def test_a_park_s_opening_and_size_go_before_its_description_and_one_with_nothing_to_tell_isn_t_used():
    """REQ-SPOT-REFERENCES F-27."""
    c = collected()
    park = mu.match(c, [("way/200", 35.3201, 139.5491, mu.spot_keys({"name": "Park"}))])["way/200"]
    assert park == [{
        "source": "municipal-park", "part": "summary", "text": "開設 1931年。面積 12,000 平方メートル。川沿いの桜並木で知られる。",
        "title": "公園一覧", "publisher": "沖縄県南風原町", "url": "https://cat.example/dataset/haebaru-park", "license": "CC-BY-4.0",
        "retrieved": "2026-12-13",
    }]
    assert c.report.rows["municipal-park:short"] == 1
    assert mu.park_facts({"opened": "昭和6年", "area": "なし"}) == ""

