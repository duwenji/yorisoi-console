"""wikipedia.py with a stand-in for the Wikipedia API (platform REQ-SPOT-REFERENCES F-1〜F-5, REQ-RICH-TALK F-1〜F-6)."""

from datetime import datetime, timezone

import wikipedia as wp

NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)

SHRINE = """鶴岡八幡宮（つるがおかはちまんぐう）は、神奈川県鎌倉市にある神社。旧社格は国幣中社で、現在は神社本庁の別表神社。鎌倉の中心にあり、源氏の氏神として信仰されてきた。[1]

== 歴史 ==
康平6年（1063年）、源頼義が京都の石清水八幡宮を由比郷に勧請したのが始まりとされる。治承4年（1180年）、源頼朝が現在の地に移した。連絡先は 0467-22-0315、https://www.example.jp/ を参照。

=== 近世 ===
江戸時代には徳川家の保護を受け、社殿が造り替えられた。

== 伝承 ==
境内の大銀杏の陰に公暁が隠れ、源実朝を討ったと伝えられる。この銀杏は「隠れ銀杏」と呼ばれた。

== 年表 ==
1063年 - 創建
1180年 - 遷座

== 脚注 ==
1. 社伝による。
"""

TOWN = """雪ノ下（ゆきのした）は、神奈川県鎌倉市の地名。鶴岡八幡宮の門前に広がる町である。

== 地名の由来 ==
冬に雪を蓄えて幕府に献上した雪の下という地に由来すると伝えられる。

== 歴史 ==
鎌倉時代には幕府の御所が置かれた。

== 伝説 ==
この話は町には使わない。境内で何かがあったという話がある。
"""

LIST_ONLY = """ある寺は、鎌倉にある寺で、古くから地域の人々に親しまれてきた寺院である。

== 沿革 ==
1250年 創建
1333年 焼失
1600年 再建
"""


class Api:
    """Answers `prop=info|pageprops` from [pages] (title: rev, or (rev, disambiguation)), and the extracts from [texts]."""

    def __init__(self, pages, texts, redirects=None, failing=()):
        self.pages, self.texts, self.redirects, self.failing = pages, texts, redirects or {}, set(failing)
        self.asked: list[tuple[str, list[str]]] = []

    def __call__(self, params):
        titles = params["titles"].split("|")
        what = "info" if "info" in params["prop"] else "leads" if params.get("exintro") else "full"
        self.asked.append((what, titles))
        if self.failing & set(titles):
            raise IOError("down")
        if what == "info":
            redirects = [r for t in titles if (r := self.redirects.get(t))]
            pages = []
            for t in titles:
                name = self.redirects.get(t, {}).get("to", t)
                if name not in self.pages:
                    pages.append({"title": name, "missing": True})
                    continue
                rev = self.pages[name]
                rev, dab = rev if isinstance(rev, tuple) else (rev, False)
                pages.append({"title": name, "lastrevid": rev, **({"pageprops": {"disambiguation": ""}} if dab else {})})
            return {"query": {"pages": pages, "redirects": redirects}}
        if what == "leads":
            return {"query": {"pages": [{"title": t, "extract": self.texts[t].split("\n\n==")[0]} for t in titles]}}
        return {"query": {"pages": [{"title": titles[0], "extract": self.texts[titles[0]]}]}}


def test_a_spot_s_lead_history_and_legend_are_cut_and_cleaned():
    out = wp.parts(SHRINE)
    assert out["summary"].startswith("鶴岡八幡宮は、神奈川県鎌倉市にある神社。")
    assert "つるがおか" not in out["summary"] and "[1]" not in out["summary"]
    # The history with its child section, without the phone number or the address.
    assert "源頼朝が現在の地に移した。" in out["history"] and "徳川家の保護" in out["history"]
    assert "0467" not in out["history"] and "http" not in out["history"]
    assert out["legend"].startswith("境内の大銀杏の陰に公暁が隠れ")
    assert all(len(out[p]) <= wp.LIMITS[p] for p in out)


def test_a_town_s_history_starts_with_its_name_and_has_no_legend():
    out = wp.parts(TOWN, area=True)
    assert out["history"].startswith("冬に雪を蓄えて")
    assert "legend" not in out


def test_a_list_of_years_is_no_history():
    assert "history" not in wp.parts(LIST_ONLY)
    assert wp.listy("1250年 創建\n1333年 焼失\n1600年 再建。")


def test_a_reading_with_an_english_name_is_left_out():
    assert wp.clean("浅草公会堂（あさくさこうかいどう、英語：Asakusa Public Hall）は、公会堂である。") == "浅草公会堂は、公会堂である。"


def test_coordinates_at_a_lead_s_start_are_left_out():
    assert wp.clean("北緯35度42分45.3秒 東経139度47分42.9秒浅草公会堂は、台東区立の公会堂である。") == "浅草公会堂は、台東区立の公会堂である。"
    assert wp.clean("北緯35度13分 東経139度6分早雲寺は寺院。") == "早雲寺は寺院。"
    in_a_sentence = "御岳山、北緯35度47分2.3秒・東経139度9分7.7秒にある。"
    assert wp.clean(in_a_sentence) == in_a_sentence


def test_text_is_cut_at_a_sentence_s_end():
    assert wp.cut("あ" * 20 + "。" + "い" * 30 + "。", 40) is None  # the first sentence alone is under 30
    assert wp.cut("あ" * 35 + "。" + "い" * 30 + "。", 50) == "あ" * 35 + "。"
    assert wp.cut("終わりのない文" * 10, 40) is None


def test_new_articles_are_fetched_whole_and_unchanged_ones_kept():
    api = Api({"鶴岡八幡宮": 5, "雪ノ下 (鎌倉市)": 7}, {"鶴岡八幡宮": SHRINE, "雪ノ下 (鎌倉市)": TOWN})
    state, report = wp.Fetcher(api, lambda: NOW).refresh({"鶴岡八幡宮": False, "雪ノ下 (鎌倉市)": True}, wp.State())
    assert report.full == 2 and not report.stale
    assert state.articles["鶴岡八幡宮"]["parts"]["legend"]
    assert state.articles["雪ノ下 (鎌倉市)"]["retrieved"] == "2026-12-13"
    api.asked.clear()
    again, report = wp.Fetcher(api, lambda: NOW).refresh({"鶴岡八幡宮": False, "雪ノ下 (鎌倉市)": True}, state)
    assert [w for w, _ in api.asked] == ["info"], "the same revisions aren't fetched again"
    assert again.articles == state.articles


def test_disambiguation_pages_and_redirects_to_a_section_are_left_out():
    api = Api(
        {"八幡宮": (3, True), "鶴岡八幡宮": 5},
        {"鶴岡八幡宮": SHRINE},
        redirects={"若宮": {"from": "若宮", "to": "鶴岡八幡宮", "tofragment": "若宮"}, "鶴岡八幡": {"from": "鶴岡八幡", "to": "鶴岡八幡宮"}},
    )
    state, report = wp.Fetcher(api, lambda: NOW).refresh({"八幡宮": False, "若宮": False, "鶴岡八幡": False}, wp.State())
    assert set(state.articles) == {"鶴岡八幡"}
    assert state.articles["鶴岡八幡"]["title"] == "鶴岡八幡宮"
    assert report.disambiguation == 1


def test_beyond_the_run_s_whole_texts_only_the_lead_and_the_sections_later():
    api = Api({"鶴岡八幡宮": 5, "雪ノ下 (鎌倉市)": 7}, {"鶴岡八幡宮": SHRINE, "雪ノ下 (鎌倉市)": TOWN})
    state, report = wp.Fetcher(api, lambda: NOW, max_full=1).refresh({"鶴岡八幡宮": False, "雪ノ下 (鎌倉市)": True}, wp.State())
    assert report.full == 1 and report.leads == 1 and report.pending == 1
    lead_only = [t for t, a in state.articles.items() if not a["full"]]
    assert len(lead_only) == 1 and set(state.articles[lead_only[0]]["parts"]) == {"summary"}
    # Next week the waiting one is read whole.
    later, report = wp.Fetcher(api, lambda: NOW, max_full=1).refresh({"鶴岡八幡宮": False, "雪ノ下 (鎌倉市)": True}, state)
    assert all(a["full"] for a in later.articles.values()) and report.full == 1


def test_too_many_failures_keep_last_week_s_articles():
    old = wp.State({"鶴岡八幡宮": {"rev": 1, "full": True, "title": "鶴岡八幡宮", "retrieved": "2026-12-06", "parts": {"summary": "x" * 40}}})
    api = Api({"鶴岡八幡宮": 5}, {"鶴岡八幡宮": SHRINE}, failing={"鶴岡八幡宮"})
    state, report = wp.Fetcher(api, lambda: NOW).refresh({"鶴岡八幡宮": False}, old)
    assert report.stale and state is old


def test_refs_entries_follow_the_contract():
    article = {"title": "鶴岡八幡宮", "retrieved": "2026-12-13", "parts": wp.parts(SHRINE)}
    entries = wp.refs(article, ("summary", "history", "legend"))
    assert [e["part"] for e in entries] == ["summary", "history", "legend"]
    assert entries[0]["url"] == "https://ja.wikipedia.org/wiki/%E9%B6%B4%E5%B2%A1%E5%85%AB%E5%B9%A1%E5%AE%AE"
    assert {e["license"] for e in entries} == {"CC-BY-SA-4.0"} and {e["publisher"] for e in entries} == {"Wikipedia"}
    assert wp.refs(article, ("summary", "history")) == entries[:2]
