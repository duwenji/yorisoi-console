"""What publish.py uploads, deletes, and refuses (platform API-SPOT-TILES S-6)."""

import publish


def manifest(tiles: dict, spots: int = 100) -> dict:
    return {"osmTimestamp": "t", "tiles": tiles, "counts": {"spots": spots, "facilities": 0, "shops": 0, "signals": 0}}


def test_only_changed_and_new_tiles_are_uploaded_and_gone_ones_deleted():
    old = manifest({"base/a": "1", "base/b": "2", "base/c": "3"})
    new = manifest({"base/a": "1", "base/b": "9", "base/d": "4"})
    assert publish.changes(old, new) == (["base/b", "base/d"], ["base/c"])
    assert publish.changes(None, new) == (["base/a", "base/b", "base/d"], [])


def test_a_big_drop_is_refused():
    old = manifest({f"base/{i}": "x" for i in range(100)}, spots=1000)
    assert publish.dropped(old, manifest({f"base/{i}": "x" for i in range(95)}, spots=950)) is None
    assert "tiles dropped" in publish.dropped(old, manifest({f"base/{i}": "x" for i in range(80)}, spots=1000))
    assert "elements dropped" in publish.dropped(old, manifest({f"base/{i}": "x" for i in range(100)}, spots=500))
    assert publish.dropped(None, manifest({})) is None


def test_delivered_files_are_uploaded_when_changed_and_kept_when_not_made(tmp_path):
    (tmp_path / "municipality-points").mkdir()
    (tmp_path / "municipality-points" / "18.csv").write_text("code,name,lat,lon\n", encoding="utf-8")
    made = publish.delivered(tmp_path)
    assert list(made) == ["municipality-points/18.csv"]
    old = {**manifest({}), "files": {"municipality-points/18.csv": "old", "municipality-points/46.csv": "x"}}
    new, upload = publish.keep_files(old, manifest({}), made)
    assert upload == ["municipality-points/18.csv"]
    assert new["files"]["municipality-points/46.csv"] == "x", "a prefecture not made keeps last week's file"
    assert publish.keep_files(new, manifest({}), made)[1] == []
    assert "位置参照情報（国土交通省）を加工して作成" in publish.license_text(new)


def test_the_license_names_the_sources_of_the_towns_readings():
    places = {"towns": 3, "kenAll": "2026-10-23", "isjFiles": ["大字・町丁目位置参照情報　国土交通省（2025年、13000-19.0b.zip）"]}
    text = publish.license_text({**manifest({}), "places": places})
    assert "郵便番号データ（日本郵便株式会社、2026-10-23）" in text
    assert "- 大字・町丁目位置参照情報　国土交通省（2025年、13000-19.0b.zip）" in text
    assert "郵便番号データ" not in publish.license_text({**manifest({}), "places": {"failed": "x"}})


def test_refs_tiles_are_published_by_their_own_list_and_kept_when_they_fail():
    old = {**manifest({"base/a": "1"}), "refsTiles": {"refs/a": "1", "refs/b": "2"}}
    new = {**manifest({"base/a": "1"}), "refsTiles": {"refs/a": "1", "refs/c": "3"}}
    assert publish.changes(old, new, "refsTiles") == (["refs/c"], ["refs/b"])
    failed = {**manifest({"base/a": "1"}), "refs": {"failed": "OSError: down"}}
    kept = publish.keep_refs(old, failed)
    assert kept["refsTiles"] == old["refsTiles"] and kept["refs"]["kept"]
    assert publish.keep_refs(old, new) is new


def test_the_license_says_the_refs_are_wikipedia_s_under_cc_by_sa():
    text = publish.license_text({**manifest({}), "refsTiles": {"refs/a": "1"}})
    assert "CC BY-SA 4.0" in text and "v1/refs/" in text
    assert "v1/refs/" not in publish.license_text(manifest({}))
