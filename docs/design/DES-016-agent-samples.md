# DES-016 準備役の見本を審査の画面に並べる（下書き）

## 文書情報

| 項目 | 内容 |
|---|---|
| 文書ID | DES-016 |
| ドキュメント種別 | 機能設計書 |
| 対象システム/機能 | validator（`validator/`）: 準備役の見本を作る Lambda、管理 API（`api/src/console/`）: 見本を頼む・読む、SPA（`web/`）: 審査の画面、インフラ（`infra/`） |
| 承認者 | 開発者 |
| ステータス | 下書き |
| 版 | 0.1 |

## 目的・背景

チャンネルの `agent.mode` が `plan` のとき、アプリの準備役は、そのチャンネルの方針（場面・つなぎ方・出どころ・`skip`・話題）と運営の台帳で、その日の話の筋を作って話す（platform [ADR-AGENT](https://github.com/duwenji/yorisoi-platform/blob/main/docs/decisions/ADR-AGENT.md)）。方針を読むだけでは、実際にどんな話が出るかは分からない。

本書は、審査する運営が、見本の市区町村 3 つ（都市・郊外・いなか）と審査の日で準備役を動かし、できた筋と、その筋を話し手が話した見本を、審査の画面で見られるようにする（A-54）までを決める。準備役は、アプリと同じ JVM の部品（kit-web・kit-agent・kit-agent-tools、platform 2.54.0）で動かす（A-51）。

## スコープ・非スコープ

スコープ:
- 審査の画面のボタンで、申請中のチャンネルの準備役を見本の市区町村 3 つで動かす
- 筋（段・つなぎ・事実・出どころ）と、準備の記録（AI の回数・読んだページ・捨てたもの）を画面に出す
- 筋の各段を話し手に話させる見本を、今の「話させた見本」（審査基準 2.7）と同じ流れで作り、審査の記録に残せる
- 見本の市区町村の設定

非スコープ:
- スポットの準備（A-32 ③）の見本。走る道がないので、最初の版は筋だけ（未決事項 No.2）
- 見本をアプリに配ること（A-54。見本は審査のためだけに残す）
- 機械審査（DES-004）のたびに自動で動かすこと（未決事項 No.3）

## 対応元ID（トレーサビリティ）

| 対応元ID | 内容 | 対応状況 |
|---|---|---|
| platform ADR-AGENT A-54 | 見本の市区町村 3 つと審査の日で準備役を動かし、筋と話を審査の画面に並べる。アプリには配らない | G-1〜G-12 |
| platform ADR-AGENT A-51 | アプリと validator が同じコードで判断する | G-4・G-7 |
| platform ADR-AGENT A-16・A-33 | 用途ごとのモデル、1 回の準備の回数の上限 | G-5・G-6 |
| platform ADR-AGENT A-19・A-20 | ページを読む作法（robots.txt・User-Agent・同時の数） | G-7 |
| platform AC-12 | validator が見本の筋と話を審査の画面に出す（console の e2e） | G-10・テスト |
| API-001 C-1・C-13 | 見本のプロンプト、運営の API キーを残さない | G-8 |
| 審査基準 2.7 | 話させた見本の確認 | G-9・G-10 |

## 方針・決定事項

### 動かすところ

| No. | 判断 | 理由 |
|---|---|---|
| G-1 | 審査の画面（`in_review`）に「準備役の見本を作る」ボタンを置く。`agent.mode` が `plan` のチャンネルだけ。押すと、管理 API が新しい Lambda **AgentSamples**（validator と同じ ZIP、別のハンドラー）を非同期で呼び、すぐ 202 を返す | 1 回で AI を最大 15 回呼び、ページも読むので、見る人が要るときだけ動かす。3 か所で 1 分ほどかかり、API の 1 回の応答では待てない |
| G-2 | 審査の日は、押した日（日本時間）。画面で別の日も選べる（今日から前後 30 日） | 季節によって出る話が違う。審査の時期と公開の時期がずれる |
| G-3 | 見本の市区町村は 3 つ（都市・郊外・いなか）で、Parameter Store `/yorisoi-console/{env}/agent-sample-places` に `[{ "code": "182010", "label": "都市" }, …]` で持つ。最初の値は福井県の福井市（都市）・鯖江市（郊外）・池田町（いなか） | 台帳を公開したのがまだ福井県だけ。台帳のない都道府県では、読める出どころがチャンネルのものだけになる |

### 準備のしかた

| No. | 判断 | 理由 |
|---|---|---|
| G-4 | アプリと同じ部品で準備する: kit-agent `Preparer`、kit-agent-tools `StandardTools`、プロンプトは各活動の代表のアプリの `agent/system`（歩く SanpoGuide、自転車 CycleGuide。両方のチャンネルは両方）。チャンネルの方針の絞り込み（A-7）もアプリと同じ | 審査で見た筋とアプリの筋がずれない（A-51） |
| G-5 | 渡す事実は、審査の日の暦（kit-calendar）、季節の観測（タイルのバケットの `season-obs/{寒候年}.json`）、台帳（`web-sources/{pp}.json`）と除外リスト（`web-exclusion.json`）。天気・催しの一覧・周りのスポット・素材は渡さない | 天気と周りは、その場にいないと決まらない。催しは台帳のページから読める |
| G-6 | AI は運営の Bedrock（ap-northeast-1）で、中継と同じ用途ごとのモデル（Parameter Store `model-agent`・`model-hints`）。道具の定義は core-agent `AgentTools`（中継が持つ写しと同じもの）。1 回の準備の上限は A-33 のまま（準備役 3 回・手がかり作り 2 回）、1 回のボタンで 3 か所 | 中継と同じモデルでないと、アプリと違う筋になる。利用者の 1 日の回数には数えない |
| G-7 | ページは kit-web `PageFetcher` で、アプリと同じ作法（robots.txt・2 つずつ・同じサイトは 1 つずつ・5 秒・1 MB）で読む。User-Agent は `YorisoiConsole-review/1.0`。ページと手がかりのキャッシュはその 1 回の中だけ（Lambda の `/tmp`） | 読む先のサイトにとって、アプリと同じ振る舞いにする。運営が読んだ結果を残して配らない（A-54） |

### 見本と画面

| No. | 判断 | 理由 |
|---|---|---|
| G-8 | 結果は記録のバケットの `agent-samples/{submissionId}/{runId}.json` に置く: 日付、モデル、か所ごとの市区町村・結果（`ready`・`none` とその理由）・筋（つなぎ方・段の話題・つなぎ・事実と出どころ）・準備の記録（AI の回数・読んだページ・捨てたもの・かかった時間）、それに筋の各段の話し手の見本のプロンプト（API-001 `SamplePrompts` と同じ形） | 審査の記録と一緒に残る。API キーは入らない（C-13） |
| G-9 | 話し手の見本は、今の「話させた見本」と同じく、運営がブラウザで自分のキーで話させ、「この見本を審査の記録に残す」で残す。見本のプロンプトは、代表のアプリのプロンプト・パックの `chat`（話題「調べた話」）に筋の段を入れて作る | 今の流れのまま。話し手の AI を運営のキーで選べる |
| G-10 | 画面には、か所ごとに筋を表で出す（段・話題・つなぎ・事実・出どころ。出どころはページへのリンク）。筋ができなかったか所は理由を出す（読める出どころがない、AI が型を守らなかった、など） | 方針と出どころで何が出るかを、審査する人が見られる |
| G-11 | 筋の段を話し手の入力にする形（`thread` の変数）は、各アプリのプロンプト・パックに置き、アプリと validator が同じものを使う | 今はアプリの `ResearchedStep.vars()` にあり、validator が写すとずれる（A-51） |
| G-12 | 1 つの申請で同時に動かせるのは 1 回。動いている間はボタンを押せない。結果は申請の審査の記録と同じだけ残す | 押し間違いで AI を重ねて呼ばない |

## API

| メソッド・パス | 内容 |
|---|---|
| `POST /api/admin/channels/{channelId}/submissions/{submissionId}/agent-samples` | 本文 `{ "date"?: "2026-11-23" }`。`plan` でないチャンネルは 409 `not_planned`、動いている最中は 409 `already_running`。202 `{ "runId" }` |
| `GET /api/admin/channels/{channelId}/submissions/{submissionId}/agent-samples` | その申請の見本の一覧（新しい順）。各要素は `{ runId, state: "running" \| "done" \| "failed", date, requestedBy, requestedAt, result? }` |

## インフラ

- Lambda **AgentSamples**: Java 21・ARM64・1,536 MB・5 分。validator と同じ ZIP、ハンドラー `console.validator.AgentSamplesHandler::handleRequest`
- 権限: 記録のバケットの `agent-samples/*` の読み書き、受付のバケットの申請のパッケージの読み取り、タイルのバケットの `web-sources/*`・`web-exclusion.json`・`season-obs/*`・`municipality-points/*` の読み取り（バケット名は DES-015 の `/yorisoi-spot-tiles/{env}/bucket`）、Parameter Store の 3 つの読み取り、Bedrock の `InvokeModel`（`model-agent`・`model-hints` のモデル）
- 管理 API の Lambda に、AgentSamples を `InvokeFunction`（`Event`）する権限

## テスト

- validator: 見本の市区町村 3 つで、決まった AI（テスト用の `PreparerModel`）と MockWebServer のページで筋ができ、記録の形になる。`plan` でないチャンネルは動かない。台帳のない市区町村はチャンネルの出どころだけで準備する
- validator: 話し手の見本のプロンプトに、筋の段が区切りと出どころつきで入る（プロンプト・パックの `thread` の変数と同じ）
- 管理 API: 409 の 2 つ、202、一覧の並び
- e2e（AC-12）: 審査の画面でボタンを押し、筋の表と話させた見本が出る（AI はテスト用）

## 未決事項

| No. | 内容 | 案 |
|---|---|---|
| 1 | 見本の市区町村を、ほかの都道府県の台帳を公開したあとに替えるか | 都市・郊外・いなかの台帳がそろった都道府県に替える。Parameter Store を直すだけ |
| 2 | スポットの準備の見本 | 見本の市区町村ごとに、決まったスポット 1 つで準備する。最初の版には入れない |
| 3 | 機械審査のたびに自動で動かすか | 動かさない（G-1）。AI とページの読み取りが申請のたびに増える |

## 関連ドキュメント

- platform [ADR-AGENT](https://github.com/duwenji/yorisoi-platform/blob/main/docs/decisions/ADR-AGENT.md) A-16・A-19・A-20・A-33・A-51・A-54、AC-12
- [DES-004 機械審査](DES-004-machine-review.md)、[DES-005 審査](DES-005-review.md)、[DES-015 出どころの台帳と除外リスト](DES-015-web-sources.md)
- [審査基準](https://github.com/duwenji/yorisoi-platform/blob/main/docs/policies/channel-review.md) 2.7
