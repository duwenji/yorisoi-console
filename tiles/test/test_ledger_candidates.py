"""ledger_candidates.py: the candidates for the ledger's municipal rows (platform AGENT A-22)."""

import json
from datetime import datetime, timezone

import events as ev
import ledger_candidates as lc

TOP = """<html><head><meta charset="utf-8"><title>福井市ホームページ</title>
<link rel="alternate" type="application/rss+xml" href="/news.xml" title="新着情報">
</head><body><h1>福井市</h1><a href="/rss/list9.xml">RSS</a><a href="https://other.example/x.xml">よそ</a></body></html>"""
FEED = b"""<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>a</title></item></channel></rss>"""
NO_FEED = """<html><head><title>池田町</title></head><body>
<a href="/news/2026/11/01.html">11月1日 お知らせ</a>
<a href="/hinan/list.html">避難所一覧</a>
<a href="/recruit/">一覧を見る</a>
<a href="/event/">イベント一覧</a>
<a href="/news.html">新着情報一覧を見る</a>
<a href="/">トップ</a></body></html>"""


def server(pages: dict[str, tuple[int, bytes]]):
    calls = []

    def get(url, **_):
        calls.append(url)
        status, body = pages.get(url, (404, b""))
        return ev.Response(status, body)

    get.calls = calls
    return get


def row(site="https://www.city.fukui.lg.jp/", name="福井県福井市"):
    return lc.Row("182010", name, "municipality", site, "Q201618")


def test_a_site_that_passes_the_check_gives_its_feeds():
    get = server({
        "https://www.city.fukui.lg.jp/robots.txt": (404, b""),
        "https://www.city.fukui.lg.jp/": (200, TOP.encode()),
        "https://www.city.fukui.lg.jp/news.xml": (200, FEED),
        "https://www.city.fukui.lg.jp/rss/list9.xml": (200, b"<html>not a feed</html>"),
    })
    r = lc.Checker(get, None).check(row())
    assert (r.check, r.why, r.title) == ("ok", [], "福井市ホームページ")
    assert [(x.url, x.form, x.title) for x in r.reads] == [("https://www.city.fukui.lg.jp/news.xml", "feed", "新着情報")]
    assert "https://other.example/x.xml" not in get.calls, "only the same site"


def test_without_a_feed_the_lists_are_ranked_by_number_and_the_unsuitable_left_out():
    get = server({"https://www.town.ikeda.fukui.jp/": (200, NO_FEED.encode())})
    offered = []

    def rank(texts):
        offered.extend(texts)
        return [1, 0, 7]  # the second first; a number out of range is dropped

    r = lc.Checker(get, rank).check(row("https://www.town.ikeda.fukui.jp/", "福井県今立郡池田町"))
    assert r.check == "ok"
    assert offered == ["イベント一覧（/event/）", "新着情報一覧を見る（/news.html）"], "no dated article, no 避難, no recruit, no top"
    assert [x.url for x in r.reads] == ["https://www.town.ikeda.fukui.jp/news.html", "https://www.town.ikeda.fukui.jp/event/"]
    assert all(x.form == "list" for x in r.reads)


def test_a_site_that_fails_is_for_the_operator_and_one_that_refuses_is_unreadable():
    get = server({"https://www.example.com/": (200, "<title>観光案内</title>".encode())})
    r = lc.Checker(get, None).check(row("https://www.example.com/"))
    assert r.check == "review" and r.reads == []
    assert r.why == ["題名・見出しに「福井市」がない", "ドメインが自治体の形でない"]

    robots = server({"https://www.city.fukui.lg.jp/robots.txt": (200, b"User-agent: *\nDisallow: /\n")})
    assert lc.Checker(robots, None).check(row()).check == "unreadable"
    forbidden = server({"https://www.city.fukui.lg.jp/": (403, b"")})
    assert lc.Checker(forbidden, None).check(row()).why == ["HTTP 403"]
    assert lc.Checker(server({}), None).check(row(site=None)).why == ["Wikidata に公式サイトがない"]


def test_the_rows_are_the_prefecture_and_its_municipalities_with_a_city_s_wards_as_one():
    sites = {
        "140007": [lc.Site("Q1", "https://www.pref.kanagawa.jp/", "神奈川県")],
        "141003": [lc.Site("Q2", "http://www.city.yokohama.lg.jp/en/", "横浜市"), lc.Site("Q2", "https://www.city.yokohama.lg.jp/", "横浜市")],
        "142018": [lc.Site("Q3", "https://www.city.yokosuka.kanagawa.jp/", "横須賀市"), lc.Site("Q3", "https://yokosuka.example/", "横須賀市")],
    }
    names = {"141011": "神奈川県横浜市鶴見区", "141020": "神奈川県横浜市神奈川区", "142018": "神奈川県横須賀市", "143014": "神奈川県三浦郡葉山町"}
    rows = lc.rows_of(14, names, sites)
    assert [(r.code, r.name, r.kind) for r in rows] == [
        ("140007", "神奈川県", "prefecture"), ("141003", "神奈川県横浜市", "municipality"),
        ("142018", "神奈川県横須賀市", "municipality"), ("143014", "神奈川県三浦郡葉山町", "municipality"),
    ]
    assert rows[1].site == "https://www.city.yokohama.lg.jp/" and rows[1].why == [], "the top page; the English page is the same site"
    assert rows[2].why == ["Wikidata に公式サイトが 2 つある"]
    assert rows[3].site is None


def test_the_names_for_a_title_and_the_shape_of_a_domain():
    assert lc.short_name("福井県今立郡池田町") == "池田町"
    assert lc.short_name("北海道札幌市") == "札幌市"
    assert lc.short_name("東京都千代田区") == "千代田区"
    assert lc.gov_domain("www.city.fukui.lg.jp") and lc.gov_domain("www1.city.obama.fukui.jp") and lc.gov_domain("www.pref.kanagawa.jp")
    assert not lc.gov_domain("www.fukui-kanko.jp")


def test_wikidata_s_answer_and_a_run():
    body = {"results": {"bindings": [
        {"item": {"value": "http://www.wikidata.org/entity/Q201618"}, "code": {"value": "182010"}, "site": {"value": "https://www.city.fukui.lg.jp/"}, "label": {"value": "福井市"}},
        {"item": {"value": "http://www.wikidata.org/entity/Q201618"}, "code": {"value": "182010"}, "site": {"value": "https://www.city.fukui.lg.jp/"}},
        {"item": {"value": "http://www.wikidata.org/entity/Q9"}, "code": {"value": "x"}, "site": {"value": "https://a.example/"}},
    ]}}
    get = server({})
    sites = lc.wikidata_sites(lambda url, **_: ev.Response(200, json.dumps(body).encode()))
    assert sites == {"182010": [lc.Site("Q201618", "https://www.city.fukui.lg.jp/", "福井市")]}
    doc = lc.candidates(18, lc.rows_of(18, {"182010": "福井県福井市"}, sites), lc.Checker(get, None), datetime(2026, 11, 22, tzinfo=timezone.utc))
    assert doc["prefecture"] == "18" and doc["counts"] == {"ok": 0, "review": 2, "unreadable": 0}
    assert doc["rows"][1]["why"] == ["HTTP 404"]


def test_the_delivered_points_are_read_gzipped_or_not():
    import gzip

    text = "code,name,lat,lon\n182010,福井県福井市,36.0,136.2\n"
    assert lc.points_text(gzip.compress(text.encode())) == text
    assert lc.points_text(text.encode()) == text


def test_a_feed_in_shift_jis_reads_and_a_surprise_doesn_t_stop_the_run():
    sjis = '<?xml version="1.0" encoding="Shift_JIS"?><rss version="2.0"><channel><title>新着</title><item><title>水仙</title></item></channel></rss>'
    assert lc.is_feed(sjis.encode("cp932"))
    assert not lc.is_feed('<?xml version="1.0" encoding="Shift_JIS"?><html></html>'.encode("cp932"))

    class Broken(lc.Checker):
        def check(self, row):
            raise ValueError("surprise")

    doc = lc.candidates(18, [row()], Broken(server({}), None), datetime(2026, 11, 22, tzinfo=timezone.utc))
    assert doc["rows"][0]["check"] == "review" and doc["rows"][0]["why"] == ["確かめられなかった: ValueError"]


DOORS = """<html><head><title>大鰐町</title></head><body><h1>大鰐町</h1>
<a href="/kanko/">観光情報</a>
<a href="/bousai/">防災情報 くらしの備え</a>
<a href="/home.html">くらしの情報</a>
</body></html>"""
RESIDENTS = """<html><head><title>くらしの情報</title>
<link rel="alternate" type="application/rss+xml" href="/rss/news.xml" title="新着情報">
</head><body><a href="/news/">新着情報一覧</a></body></html>"""


def test_a_top_page_of_doors_is_read_one_page_further_on_the_residents_door():
    base = "https://www.town.owani.lg.jp/"
    get = server({
        base: (200, DOORS.encode()),
        base + "home.html": (200, RESIDENTS.encode()),
        base + "rss/news.xml": (200, FEED),
    })
    r = lc.Checker(get, None).check(row(base, "青森県南津軽郡大鰐町"))
    assert (r.check, r.why) == ("ok", [])
    assert [(x.url, x.form) for x in r.reads] == [(base + "rss/news.xml", "feed")]
    assert base + "bousai/" not in get.calls, "no door to 防災"
    assert base + "kanko/" not in get.calls, "a door to the residents' pages only"


WORDPRESS = """<html><head><title>小笠原村公式サイト</title>
<link rel="stylesheet" href="/wp-content/themes/x/style.css"></head><body>
<a href="/category/topics/">お知らせ一覧</a></body></html>"""


def test_a_wordpress_site_gives_its_lists_as_feeds():
    base = "https://www.vill.ogasawara.tokyo.jp/"
    get = server({
        base: (200, WORDPRESS.encode()),
        base + "category/topics/feed/": (200, FEED),
        base + "feed/": (200, FEED),
    })
    r = lc.Checker(get, None).check(row(base, "東京都小笠原村"))
    assert [(x.url, x.form, x.title) for x in r.reads] == [
        (base + "category/topics/feed/", "feed", "お知らせ一覧"),
        (base + "feed/", "feed", "新着"),
    ]


def test_of_two_official_sites_the_japanese_one_comes_first():
    english = lc.Site("Q1022925", "https://en.vill.ogasawara.tokyo.jp/", "")
    japanese = lc.Site("Q1022925", "https://www.vill.ogasawara.tokyo.jp/", "")
    path = lc.Site("Q1", "https://www.city.example.lg.jp/en/", "")
    assert sorted([english, japanese], key=lc._site_order)[0] is japanese
    assert sorted([path, lc.Site("Q1", "https://www.city.example.lg.jp/", "")], key=lc._site_order)[0] is not path
    rows = lc.rows_of(13, {"134210": "東京都小笠原村"}, {"134210": [english, japanese]})
    assert (rows[1].site, rows[1].why) == (japanese.url, []), "a site in another language is not a second site"
    for other in ("https://www.english.metro.tokyo.lg.jp/", "https://www.city.kanazawa.ishikawa.jp/index_e.html",
                  "https://www.funabashi-multilingual.info/", "https://www.pref.osaka.lg.jp.v.agb.hp.transer.com/default.html"):
        assert lc.other_language(other), other
    assert not lc.other_language("https://www.city.tsuruoka.lg.jp/") and not lc.other_language("https://www.tsuruokacity.com")
    two = lc.rows_of(6, {"062031": "山形県鶴岡市"}, {"062031": [lc.Site("Q", "https://www.tsuruokacity.com", ""), lc.Site("Q", "https://www.city.tsuruoka.lg.jp/", "")]})
    assert two[1].why == ["Wikidata に公式サイトが 2 つある"], "two Japanese sites are for the operator"
