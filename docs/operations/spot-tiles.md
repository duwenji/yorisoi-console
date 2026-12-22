# スポットのタイルの手順

運営のスポットのタイル（platform [API-SPOT-TILES](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-SPOT-TILES.md)）と、その地域の催しの層（platform [REQ-LOCAL-EVENTS](https://github.com/duwenji/yorisoi-platform/blob/main/docs/requirements/REQ-LOCAL-EVENTS.md)）、参考の文章の層（platform [REQ-SPOT-REFERENCES](https://github.com/duwenji/yorisoi-platform/blob/main/docs/requirements/REQ-SPOT-REFERENCES.md)・[REQ-RICH-TALK](https://github.com/duwenji/yorisoi-platform/blob/main/docs/requirements/REQ-RICH-TALK.md)）を配備し、作り直し、止まったときに直す手順。タイルは管理システムとも運営の AI とも別のスタック（`YorisoiSpotTiles-<env>`）で、別の CDK アプリ（`infra/bin/tiles.ts`）から配備する。

## 構成

| 部品 | 内容 |
|---|---|
| S3 | `v1/base/<geohash>.json`・`v1/shops/<geohash>.json`・`v1/events/<geohash>.json`・`v1/refs/<geohash>.json`（gzip。催しの層は催しのあるタイルだけ、参考の文章の層は文章のあるタイルだけ）、`LICENSE.txt`、前回のタイルの中身のハッシュ `_state/manifest.json`、前回取った Wikidata の項目 `_state/wikidata.json.gz`、前回取った Wikipedia の記事 `_state/wikipedia.json.gz`、前回取った観光施設一覧・文化財一覧・公園一覧 `_state/municipal.json.gz`、前回取った催しの一覧 `_state/events.json.gz`、位置参照情報の zip `_state/isj/<種類>/<版>/<都道府県>.zip`、町名の読みと郵便番号データ `_state/places/places.json.gz`・`_state/places/utf_ken_all.zip`。`_state/` は配信しない |
| CloudFront | バケットを OAC で配る。アクセスログは取らない（S-12）。範囲外のタイルは 404（バケットの一覧を許している）。根は `LICENSE.txt` |
| ECS Fargate のタスク（`tiles/`） | Geofabrik の抽出（本番は日本、開発用は関東。`tiles-config.ts` の `extract`）を取り、`osmium tags-filter` で絞り、`make_tiles.py` でタイルにし、`publish.py` で中身が変わったタイルだけ上げる。`make_tiles.py` は抽出を読む間に、スポットの Wikidata の項目のうち版が変わったものを `wikidata.py` で取る（platform REQ-WIKIDATA）。同じ間に、自治体のイベント一覧をカタログから探して取り、選び、位置参照情報を取る（`events.py`・`event_rows.py`・`isj.py`、REQ-LOCAL-EVENTS）。町名の読み（`base` の `places`）も、郵便番号データと全都道府県の位置参照情報（大字・町丁目）から作る（`places.py`、API-SPOT-TILES「町名の読み」）。Wikidata の項目が取れたあと、スポットと町・川・街道の Wikipedia の記事のうち版が変わったものを取り、要約・歴史・言い伝えの節を切り出して参考の文章の層にする（`wikipedia.py`・`refs.py`、API-SPOT-TILES ST-15）。記事の全文は 1 回に 12,000 件まで取り、残りは冒頭の要約だけを入れて翌週以降に回す。抽出を読む間に、催しと同じカタログから自治体の観光施設一覧・文化財一覧・公園一覧も取り、200 m 以内の同じ名前のスポット 1 つに結び付けて、その説明を同じ層に入れる。記事名のないスポットの記事は、中継が要求をきっかけに探して層に足し、バッチはそれを取り直す（`on_request.py`、F-26・F-34）。公園一覧は説明がなくても、開設の年と面積を「開設 1931年。面積 12,000 平方メートル。」の形で文にする（`municipal.py`、REQ-SPOT-REFERENCES F-6〜F-10・F-27）。4 vCPU・16GB・ディスク 40GB |
| Lambda（`RefsOnRequest`、Python。`tiles/on_request.py`） | 中継の `POST /v1/refs` と管理システムの「位置で結び付けた記事」から呼ぶ。記事名のないスポットを位置で調べて参考の文章の層に書き足し、`_state/refs-on-request/` に残す。管理システムから消すと、層から文を除き、結び付け直さない（platform REQ-SPOT-REFERENCES F-29〜F-37）。名前は Parameter Store の `/yorisoi-spot-tiles/<env>/refs-function` |
| EventBridge Scheduler | 本番は毎週水曜 3:00（日本時間）にタスクを動かす。開発用はスケジュールを無効にして置き、要るときに「いま作る」で動かす（`tiles-config.ts` の `scheduled`、ARCH-001 A-30）。台帳の候補（毎年）・季節の観測（毎時）も同じ |
| EventBridge のルール → SNS（メール） | タスクがエラーで止まったとき。タイルが前回より 1 割を超えて減ったときも、上げずに止まる（終了コード 2）。Wikidata の項目の 1 割を超えて取れなかったとき、Wikipedia の記事の 1 割を超えて確かめられなかったとき、参考の文章の層を作れなかったときは、前の週の値でタイルを上げてから知らせる（終了コード 3）。地域の催しのまとめは、`publish.py` が毎回同じ宛先に送る（REQ-LOCAL-EVENTS F-21） |

設定は `infra/lib/tiles-config.ts` にある。VPC は公開サブネットだけで、NAT ゲートウェイは置かない（タスクに公開 IP を付ける）。

## 配備

イメージを組み立てるので、Docker が動いている必要がある。

```sh
aws sso login --profile sanpo-dev
export AWS_PROFILE=sanpo-dev
cd infra
npx cdk -a "npx tsx bin/tiles.ts" diff   -c env=dev
npx cdk -a "npx tsx bin/tiles.ts" deploy -c env=dev
```

| 環境 | 配信の基点 |
|---|---|
| 開発用 | https://ds73vvo5wv45e.cloudfront.net/ |
| 本番 | https://tiles.yorisoi-guide.com/ |

1 回目（日本全体）は、ダウンロード約 9 分・絞り込み約 1.5 分・タイル作り約 3 分・書き出し約 18 分（約 49 万ファイル。範囲の `.poly` が周りの海を含むので、空のタイルが多い）。2 回目からは中身が変わったタイルだけを書く。

開発用は関東の抽出を、東京（島を除く）と神奈川を囲む長方形（`tiles-config.ts` の `bbox`）に切って作るので、開発用のタイルはその長方形の分だけある。自治体のイベント一覧・観光施設と文化財の一覧・位置参照情報も、東京・神奈川（`prefectures`）の分だけ読む。タスクは 1 vCPU・4GB。長方形の外でアプリを試すときは、本番のタイルを使うリリース版で試す（デバッグ版は、タイルのない所では Overpass で探す）。範囲を狭めた最初の回は、タイルが減ったと止まるので、下の「減ったと言って止まったとき」の `PUBLISH_ARGS=--force` で動かす。

本番は `-c env=prod` で配備し、下のコマンドのスタックの名前を `YorisoiSpotTiles-prod` に読み替える。

初めて配備すると、警報の宛先に SNS の確認メールが届く。リンクを開くまで警報は届かない。配備しただけではタイルはないので、次の「いま作る」で 1 回動かす。

## いま作る

開発用で作るとき、本番で次の水曜を待たずに作るときは、スタックの出力の値でタスクを動かす。

```sh
out() { aws cloudformation describe-stacks --stack-name YorisoiSpotTiles-dev --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
aws ecs run-task --launch-type FARGATE \
  --cluster "$(out ClusterName)" --task-definition "$(out TaskDefinition)" \
  --network-configuration "awsvpcConfiguration={subnets=[$(out Subnets)],securityGroups=[$(out SecurityGroup)],assignPublicIp=ENABLED}"
```

進み具合はロググループ（`BatchLogs`）で見る。`download` → `filter` → `make` → `publish` の順に出て、最後に `{"event":"published", "uploaded":…, "tiles":…}` が出れば終わり。`make` の終わりの行の `wikidata` に、項目の数・取り直した数・取れなかった数・値を入れたスポットの数が出る。Wikidata が混んでいると `{"event":"wikidata_lag", …}` が出て待つ。同じ行の `places` に、読みを入れた町の数（`towns`）・読みの見つからなかった町（`unmatched`）・読みが 2 つあって除いた町（`ambiguous`）・除く名前だった町（`skipped`）・町のあるタイルの数・郵便番号データの日付が出る。

確かめる:

```sh
curl -sI "$(out TilesUrl)v1/base/xn76u.json"   # 200、ETag あり、Content-Encoding: gzip
curl -sI "$(out TilesUrl)v1/base/zzzzz.json"   # 404（範囲外）
curl -s  "$(out TilesUrl)v1/errands/xn76u.json" --compressed | head -c 300   # 用事の層（チェーン店を含む店と駅。platform REQ-REQUESTS F-4）
curl -s  "$(out TilesUrl)"                     # LICENSE.txt
```

開発用で季節の観測（毎時、AGENT A-27）が要るときは、Lambda を 1 回動かす。

```sh
aws lambda invoke --function-name "$(out SeasonObsFunction)" /dev/null
```

## 減ったと言って止まったとき

`{"event":"not_published","reason":"elements dropped from … to …"}` で止まったときは、前の週のタイルがそのまま配られている。Geofabrik の抽出が壊れていた、OSM で大きな削除があった、などを確かめる。

- 抽出がおかしかった: 次の週を待つか、翌日に「いま作る」で動かし直す
- 減ったのが正しい（大量の誤ったデータが消されたなど）: `PUBLISH_ARGS=--force` を渡して動かす

```sh
aws ecs run-task ...（上と同じ） \
  --overrides '{"containerOverrides":[{"name":"make","environment":[{"name":"PUBLISH_ARGS","value":"--force"}]}]}'
```

## Wikidata が取れなかったと知らせが来たとき

`{"event":"wikidata_stale", …}` で終わったときは、タイルは上がっていて、Wikidata の値だけが前の週のまま。Wikidata が長く止まっていた・混んでいたことが多い。次の週に取り直されるので、何もしなくてよい。続くときは、ログの `wikidata_lag` と、`failed` の数を見る。

`_state/wikidata.json.gz` を消すと、次の回に全項目を取り直す（30〜50 分ほど延びる）。

## 参考の文章が取れなかったと知らせが来たとき

`{"event":"refs_stale", …}` で終わったときは、タイルは上がっていて、参考の文章の層だけが前の週のまま（`failed` があれば層ごと、`wikipedia.stale` が真なら記事が前の週のまま）。Wikipedia が混んでいたことが多いので、次の週を待つ。`failed` のエラーが続くときは、ログを見て直す。

`make` の行の `refs` に、文章のあるスポット・町や川や街道・タイルの数と、層の大きさ（`bytes`）が出る。`manifest.json` の `refs.municipal` に、観光施設一覧・文化財一覧・公園一覧のデータセットの数、行の数（結び付いた・同じ名前のスポットが近くにない・近くに 2 つある・位置がない・文が短い）、使わなかったデータセット（ライセンスの版が分からない・決まった形でない・取れない）が出る。取り込みが失敗しても、参考の文章の層は Wikipedia だけで作る（`refs.municipal.failed`）。`refs.boards` に、OSM の説明板（文のあるもの。platform REQ-SPOT-REFERENCES F-28）の数と、スポットに結び付いた・50 m 以内にスポットがない・文が短い数が出る。`wikidata.errands` は、Wikidata の値を入れた用事の層の店の数（REQ-WIKIDATA F-31）。`manifest.json` の `refs.wikipedia` の `pending` は、全文をまだ取れていない記事の数で、週ごとに減っていく。

`_state/wikipedia.json.gz` を消すと、次の回にすべての記事を取り直す（全文は 1 回に 12,000 件までなので、数週かけて埋まる）。使わない観光施設一覧・文化財一覧・公園一覧は、`tiles/events_config.json` の `refs_blocked` に CSV の URL かデータセットのページの URL を足す。

Wikipedia の記事名のないスポットの記事は、バッチでは探さない。アプリの要求をきっかけに中継が探して、参考の文章の層に書き足し、見つけたもの・見つからなかったわけを `_state/refs-on-request/{geohash}.json` に残す（`on_request.py`、REQ-SPOT-REFERENCES F-26・F-29〜F-37。中継の側の手順は ai-relay.md、結び付きを読んで消すのは管理システムの「位置で結び付けた記事」）。バッチはそこで見つかった記事名を読み、ほかの記事と同じに版を確かめて文を取り直す（F-34）。`manifest.json` の `refs.onRequest` に、残っている記事の数（`kept`）と、層に入れたスポットの数（`spots`）が出る。

## 地域の催しのまとめが届いたとき

毎回、件名「Yorisoi spot tiles: 地域の催しのまとめ」のメールが届く。催しの数・タイルの数、新しく見つかったデータセット、データセットごとの件数（残した・読んだ・日付で外した・期間外・種類で外した・位置で外した）、言葉ごとの件数、エラーが並ぶ。設定は `tiles/events_config.json` にあり、直したらプルリクエストにして配備する。

- 中身のおかしいデータセット（講座ばかり・同じ行の繰り返しなど）: `blocked` に URL（またはデータセットの ID）と理由を足す（F-5）
- 外す・残す言葉が合わない: `exclude_words`・`keep_words` を直す（F-12）。言葉ごとの件数で、効いている言葉が分かる
- 「位置参照情報の新しい版が出ています」: `isj` の版を上げる。前の版の zip は `_state/isj/` に残るので、要らなければ消す
- 「催しを作れませんでした」: 前の週の催しの層がそのまま配られている（F-6b）。エラーの中身を見て、次の週を待つか直す。スポットのタイルには影響しない

### 話した催しがおかしいと知らせが来たとき

アプリの「この発言を知らせる」から、中止になった催しを話した・中身が違うと知らせが来ることがある（REQ-LOCAL-EVENTS R-1）。発言の文にある自治体の名前と催しの名前から、まとめのメールのデータセットを探す。

- 自治体の一覧が古い・おかしい: そのデータセットを `blocked` に入れ、プルリクエストにして配備する。次の週の作り直しから、そのデータセットの催しが消える
- 1 件だけ止める仕組みはない。止めるのはデータセットごと
- 作り直しまでの最大 1 週間は、端末に残ったタイルで話されうる。アプリは「予定」として話し、出どころの自治体を添える（D-10）

`_state/events.json.gz` を消すと、次の回にすべての一覧を取り直し、すべてのデータセットを「新しく見つかった」として知らせる。

## 町名の読みが作れなかったとき

`make` の行の `places` に `failed` があり `kept` が真なら、郵便番号データか、どこかの都道府県の位置参照情報が取れず、前の週の読みのままタイルを上げている。次の週に作り直されるので、何もしなくてよい。郵便番号データが取れないときは、前に取った `_state/places/utf_ken_all.zip` を使うので、続けて失敗するのは位置参照情報のほう（「位置参照情報の新しい版が出ています」のあとに古い版が消えたときなど）が多い。

読み違いを知らせられた名前は、`tiles/places.py` の `SKIP` に足してプルリクエストにし、配備する（platform PLACE-READINGS U-2）。

## 抜き出しの条件を変えるとき

条件は API-SPOT-TILES「抜き出しの条件」が正本で、kit-geo の `OverpassClient.query` と同じに保つ。用事の層（`errands`）の条件は kit-requests の `RequestKind.errand` と同じに保つ（`make_tiles.py` の `ERRAND_AMENITY`・`ERRAND_SHOP`）。変えるときは、契約・`OverpassClient`・`tiles/build.sh`（`osmium tags-filter` の式）・`tiles/make_tiles.py`（`classify`）を一緒に変え、`tiles/test` を足す。

## テスト

```sh
cd tiles
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements.txt pytest jsonschema
PYTHONPATH=. .venv/Scripts/python -m pytest -q test
```

Windows で pyosmium が読み込めないときは、バッチのイメージの中で動かす（yorisoi-platform を隣に置く）。

```sh
docker build -t yorisoi-tiles-test tiles
MSYS_NO_PATHCONV=1 docker run --rm -v "$PWD/tiles:/r/yorisoi-console/tiles" -v "$PWD/../yorisoi-platform:/r/yorisoi-platform:ro"   -w /r/yorisoi-console/tiles -e PYTHONPATH=. yorisoi-tiles-test sh -c "pip install -q pytest jsonschema && python -m pytest -q test"
```

`test_tiles_match_the_schema` は、隣に yorisoi-platform があれば（または `SPOT_TILE_SCHEMA` で）契約の JSON Schema で確かめる。
