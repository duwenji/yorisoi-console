# チャンネル管理システムの構成図

| 項目 | 内容 |
|---|---|
| 文書ID | ARCH-001 |
| ステータス | 承認済 |

yorisoi-console を 9 枚の図で説明する。図 1 で「誰が何を使い、どこに何があるか」をつかみ、図 2〜3 でリポジトリと信頼の仕組み、図 4〜8 で申請から公開まで・公開の処理・データの置き場所・メールと警報・環境を追い、図 9 でその場の素材（スタジオ・一言）の管理を見る。

- 何をするシステムか: SanpoGuide・TabiGuide に第三者のチャンネルと素材集を届けるため、チャンネル提供者・素材提供者の申請を審査し、承認したものだけを署名したリスト（承認済みチャンネル・リスト）で公開する
- アプリとの境界は [platform API-CHANNEL-LIST](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-CHANNEL-LIST.md) だけ。アプリはこのシステムの API を呼ばず、公開された静的ファイルを取りに来る
- 規模: ソース 126 ファイル・約 15,870 行（TypeScript と Kotlin。中継・タイル・スタジオのスタックを含み、テスト・生成した型・e2e を除く）、テスト 26 ファイル・約 4,600 行。管理システムの Lambda 5 つ、画面 1 つ（運営・チャンネル提供者・素材提供者で共用）、管理 API 85 操作、DynamoDB のテーブル 1 つ、S3 のバケット 4 つ

**手で配置した図・凡例・コードから確かめた細部つきの版は [architecture.html](architecture.html)**（ブラウザで開く）。この Markdown 版は GitHub の上で読むためのもので、同じ構成を Mermaid で描いている。

図はコードと CDK から手で書き起こしたもの。CDK から機械的に描いた資源の図は [AWS 資源の図](aws-diagrams.md) にある。Lambda・バケット・項目の種類を足したり変えたりしたときは、この文書と architecture.html の両方を更新する。設計の理由は [ARCH-001](architecture.md)、データの細部は [DM-001](data-model.md)、API は [API-001](../contracts/console-api.md) を見る。

## 図 1 · 全体: 4 種類の利用者と、AWS の上の 2 つの面

管理システムには 2 つの面がある。運営・チャンネル提供者・素材提供者が使う **管理の面**（ログインが要る画面と API）と、アプリが取りに来る **公開の面**（誰でも読める静的ファイル）。2 つの面をつなぐのは DynamoDB と、公開の Lambda だけ。

```mermaid
flowchart LR
  subgraph USERS["利用者"]
    OP["運営<br/>審査・取り下げ・鍵の移し替えの承認"]
    PUB["チャンネル提供者<br/>チャンネルの申請・試用チケット"]
    PROD["素材提供者<br/>素材集の申請"]
    APPUSER["SanpoGuide・TabiGuide<br/>（アプリ利用者の端末）"]
  end

  subgraph CONSOLE["管理の面（ログインが要る）"]
    CF1["CloudFront<br/>画面（SPA）と /api/*"]
    COG["Cognito<br/>ログイン・MFA 必須<br/>運営 / チャンネル提供者のグループ"]
    APIGW["API Gateway（HTTP API）<br/>JWT の確認・流量の制限"]
    API["管理 API の Lambda<br/>api/src/console"]
    INTAKE[("受付用 S3<br/>intake/・archive/<br/>intake-col/・archive-col/")]
    MR["機械審査の Lambda<br/>Kotlin・core-format"]
    NOTIFY["通知の Lambda<br/>api/src/notify"]
  end

  subgraph CORE["共有"]
    DDB[("DynamoDB<br/>1 テーブル")]
    REC[("記録用 S3<br/>見本・公開の履歴")]
    KMS["KMS<br/>署名鍵（Ed25519）"]
  end

  subgraph PUBLIC["公開の面（誰でも読める）"]
    PUBFN["公開の Lambda<br/>api/src/publish<br/>同時に 1 つだけ"]
    PS3[("公開用 S3")]
    CF2["CloudFront<br/>/.well-known・/v1・/pkg・/icons・/col・/trial"]
  end

  OP & PUB & PROD --> CF1
  CF1 -.->|ログイン| COG
  CF1 --> APIGW --> API
  PUB & PROD -->|パッケージを直接アップロード| INTAKE
  INTAKE -->|届いたら| MR
  API & MR --> DDB
  API --> REC
  MR --> REC
  API -->|承認・取り下げのあと| PUBFN
  API -->|試用チケットに署名| KMS
  API -->|結果の知らせ| NOTIFY
  PUBFN --> DDB
  PUBFN -->|リストの要約に署名| KMS
  PUBFN --> PS3 --> CF2
  PUBFN -. 毎日: 素材集の外部の素材を確かめる .-> EXT["外部の素材の URL"]
  APPUSER -->|1 日ごとに取得| CF2
  OP -. 審査の見本（ブラウザから直接） .-> AI["OpenAI / DeepSeek"]
```

- **運営** は、審査（機械の結果・パッケージの中身・AI に話させた見本）・承認・差し戻し・却下・取り下げ・チャンネル提供者の停止・鍵の移し替えの承認・鍵セットの登録をする。審査の見本は、運営のブラウザから運営のキーで AI を呼んで作る（キーはサーバーに送らない）
- **チャンネル提供者** は、登録・鍵の紐づけ・チャンネルの登録・申請・試用チケットの発行・鍵の移し替えの申し出をする。秘密鍵はブラウザの中で作り、サーバーに送らない
- **素材提供者** は、同じアカウントで素材提供者の役割を有効にし、素材集（チャンネルが参照する文字・画像などの素材のまとまり）の登録・申請・利用許諾の設定をし、自分の素材集を使っているチャンネルを見る。1 つのアカウントがチャンネル提供者と素材提供者の両方の役割を持てる（DM-001 1.3 M-16）。運営は素材集をチャンネルとは別に審査し、最初の承認のときに素材提供者の身元の確認を記録する
- **アプリ** は公開の面だけを読む。リストの署名・期限・パッケージのハッシュをアプリ自身が確かめるので、CloudFront や S3 を信用する必要はない

## 図 2 · リポジトリ: npm workspaces と、別リポジトリから借りる core-format・プロンプト・パック

```mermaid
flowchart TB
  subgraph TS["TypeScript（npm workspaces）"]
    protocol["packages/protocol<br/>platform API-CHANNEL-LIST の文書の作成と検証<br/>（署名・要約・鍵セット）"]
    types["packages/api-types<br/>管理 API の型<br/>← docs/contracts/api/console.openapi.yaml"]
    api["api<br/>publish（公開）・console（管理 API）・notify（メール）"]
    web["web<br/>画面（React + Vite）<br/>運営・チャンネル提供者"]
    infra["infra<br/>AWS CDK"]
    conf["conformance<br/>platform API-CHANNEL-LIST の準拠テスト<br/>アプリ用のテストベクタ"]
    rootkey["tools/root-key<br/>ルート鍵の CLI（オフライン）"]
    prov["tools/provision<br/>署名鍵・鍵セットの初期登録"]
    e2e["tools/e2e<br/>開発用の環境での通しの確認"]
  end
  subgraph KT["Kotlin（Gradle）"]
    validator["validator<br/>機械審査の Lambda<br/>チャンネルと素材集"]
  end
  subgraph SG["yorisoi-platform・SanpoGuide・TabiGuide（別リポジトリ）"]
    sf["core-format・prompts<br/>パッケージ・素材集の形式・確認、各アプリのプロンプト<br/>（GitHub Packages。core-format は yorisoi-platform、prompts は yorisoi-sanpoguide・yorisoi-tabiguide が公開）"]
    app["アプリ"]
  end

  api --> protocol
  api --> types
  web --> types
  conf --> protocol
  rootkey --> protocol
  prov --> protocol
  infra -->|束ねて配備| api
  infra -->|束ねて配備| web
  infra -->|束ねて配備| validator
  validator --> sf
  app --> sf
  conf -. テストベクタ .-> sf
```

- 管理 API の契約は `docs/contracts/api/console.openapi.yaml` が元で、`packages/api-types` の型を API と画面の両方が使う
- 機械審査は、アプリと同じ `core-format` で確かめ、見本は SanpoGuide・TabiGuide のプロンプト・パック（`prompts`）で組み立てる（審査とアプリの判定をずらさない）。`conformance` の `app-vectors.ts` が作った署名つきの文書で、アプリ側の確認（`ProviderDocuments`）をテストしている

## 図 3 · 信頼の鎖: アプリはルート鍵だけを知っていればよい

```mermaid
flowchart TB
  R["ルート鍵（Ed25519、オフライン）<br/>リストID sc1… = この公開鍵の指紋"]
  KS["鍵セット<br/>使ってよい署名鍵と有効期間<br/>（/.well-known/sanpo-channels に入れて公開）"]
  SK["署名鍵（KMS、半年ごとに替える）<br/>秘密鍵は KMS の外に出ない"]
  DG["リストの要約<br/>本体の SHA-256・大きさ・seq・期限"]
  L["リストの本体<br/>チャンネルごとにパッケージとアイコンの SHA-256"]
  P["パッケージ（ZIP）"]
  PS["チャンネル提供者の署名（signature.json）<br/>チャンネル提供者の鍵 = アカウントID sg1…"]
  T["試用チケット<br/>審査前のパッケージの SHA-256"]

  R -->|署名| KS -->|載せる| SK
  SK -->|署名| DG -->|ハッシュで縛る| L -->|ハッシュで縛る| P
  P -->|含む| PS
  SK -->|署名| T -->|ハッシュで縛る| P
```

- KMS は 4,096 バイトまでしか署名できないので、リストは本体ではなく要約に署名する（platform API-CHANNEL-LIST P-8）
- 素材集も同じ形で縛られる。リストの `collections[]` が素材集のパッケージ（`/col/{sha256}.zip`）の SHA-256 を持ち、素材集の中には素材提供者の署名（素材提供者の鍵 = アカウントID）が入る（platform API-MATERIALS）
- ルート鍵はリポジトリにも AWS にも置かない。開発用のルート鍵は開発者の端末の `~/.yorisoi-console/dev/`、本番のルート鍵はオフラインの端末で作る（[鍵の手順書](../operations/keys.md)）
- チャンネル提供者の鍵はチャンネル提供者のブラウザの中だけ。なくしたときは、運営の本人確認を経て新しい鍵に移す（図 4 の下）

## 図 4 · 申請から公開まで

```mermaid
sequenceDiagram
  autonumber
  participant P as チャンネル提供者（ブラウザ）
  participant API as 管理 API
  participant S3 as 受付用 S3
  participant MR as 機械審査（Kotlin）
  participant DB as DynamoDB
  participant O as 運営（ブラウザ）
  participant AI as OpenAI / DeepSeek
  participant PF as 公開の Lambda
  participant CDN as 公開用 S3 + CloudFront
  participant A as アプリ

  P->>P: パッケージを作り、自分の鍵で署名（WebCrypto）
  P->>API: 申請（1 チャンネルに審査待ち 1 つ、1 日 20 回まで）
  API-->>P: 受付用 S3 への署名つき POST（チャンネル 2MB・素材集 20MB・アイコン 100KB まで）
  P->>S3: パッケージとアイコンを直接アップロード
  S3->>MR: 届いた知らせ
  MR->>MR: ZIP・チャンネル提供者の署名・channel.json・スロット・アイコンを確認
  MR->>DB: 合格なら「審査待ち」、不合格なら理由を記録
  opt 審査の前に試す
    P->>API: 試用チケット（1 日 10 枚まで）
    API-->>P: KMS で署名した QR コード（7 日）
  end
  O->>API: 審査を始める（パッケージの中身・見本用のプロンプト）
  O->>AI: 場面ごとに話させる（運営のキー。サーバーを通らない）
  O->>API: 見本を保存し、承認 / 差し戻し / 却下
  API->>CDN: 承認なら pkg/・icons/ に置く
  API->>PF: 公開を頼む（待たない）
  API->>API: 結果のメールを頼む（図 7）
  PF->>DB: 載せるチャンネル・素材集・取り下げを読む
  PF->>CDN: リストを作り、要約を KMS で署名して置く
  A->>CDN: 1 日ごとに取得し、署名・期限・ハッシュを確かめる
```

- 差し戻し・却下には、審査基準の項目番号つきの指摘が必須。チャンネル提供者の画面とメールに出る
- **取り下げ**: 運営が理由を付けて取り下げると、リストの `revoked` に 7 日載り、アプリは端末から消して理由を知らせる
- **鍵の移し替え**: チャンネル提供者が新しい鍵を作って申し出て、運営が鍵とは別の経路で本人確認してから承認する。すべてのチャンネルと素材集が新しい鍵に移り、古い鍵の審査待ちの申請は差し戻される。新しい鍵の最初の版が承認されると、リストに `publisherChange`（素材集は `producerChange`）が 90 日載る
- **素材集**: 素材提供者の申請も同じ流れ（受付は `intake-col/`、承認したパッケージは `col/{sha256}.zip`。アイコンと AI の見本はない）。チャンネルの承認のときに、使う素材集の版・素材を「利用の記録」に書く。素材集の取り下げ・新しい版・利用許諾の縮小のときは、使っているチャンネル提供者にメールで知らせる（DES-008）
- **アプリの段**: 素材の種類ごとに、出せるアプリの版を決めている（`infra/lib/config.ts` の `appStageVersions`）。SanpoGuide・TabiGuide は段 0・1（文字・画像）が versionCode 1。段 2（音声）・段 3（映像）は大きな仮の値で、そうした素材を使うチャンネルは、対応したアプリが出るまでどのアプリにも出ない

## 図 5 · 公開の Lambda: 何度呼ばれても、作るリストは 1 つずつ

```mermaid
flowchart LR
  subgraph TRIGGERS["きっかけ"]
    t1["承認"]
    t2["取り下げ"]
    t3["鍵の移し替え"]
    t4["鍵セットの登録"]
    t5["手動（運営の画面）"]
    t6["毎日 03:00 JST<br/>（EventBridge Scheduler）"]
  end
  TRIGGERS --> PF["公開の Lambda<br/>同時実行 1"]
  PF --> R1["DynamoDB から読む<br/>載せるチャンネル・素材集（GSI2 LISTED。CH# と COL#）<br/>7 日以内の取り下げ（GSI2 REVOKED）<br/>鍵セットの先頭"]
  R1 --> B["リストの本体を作る<br/>seq = 前回 + 1、期限 14 日"]
  B --> S["要約を作り、使える署名鍵で署名<br/>（鍵セットに載っていて期間内）"]
  S --> W["公開用 S3 に置く<br/>/v1/channels.json<br/>/.well-known/sanpo-channels"]
  W --> I["CloudFront の無効化"]
  I --> H["DynamoDB に公開の記録<br/>（seq を条件に書く）<br/>記録用 S3 に published/{seq}.json"]
  H -. 毎日の実行だけ .-> X["素材集の外部の素材に HEAD<br/>結果を externalCheck に書き<br/>新しい不具合は素材提供者に知らせる"]
```

- 内容が変わらなくても毎日作り直す。リストは 14 日で切れるので、毎日の公開が 2 日止まると警報が出る（図 7）
- `seq` を条件に書くので、2 つの公開が重なっても `seq` が飛んだり戻ったりしない。古い `seq` のリストはアプリが拒む
- リストには、チャンネルの `channels[]` と並んで、素材集の `collections[]`・`revokedCollections[]` を載せる（platform API-CHANNEL-LIST）
- 毎日の外部の素材の確認（DES-009 M-7）は公開が終わった後に行い、失敗しても公開は失敗にしない。機械審査と同じ規則で内側のアドレスを拒む（M-8）

## 図 6 · データの置き場所

```mermaid
flowchart TB
  subgraph DDB["DynamoDB（1 テーブル。PK/SK + GSI1・GSI2）"]
    d1["USER#{sub} — ログインした人 → チャンネル提供者"]
    d2["PUB#{id} — アカウント（チャンネル提供者・素材提供者の役割）・鍵・移し替え・1 日の数・一度きりの文字列"]
    d3["ACCOUNT#{sg1…} — アカウントIDの予約（二度と使わせない）"]
    d4["CH#{id} — チャンネル・申請・審査の記録・試用チケット・取り下げ"]
    d4b["COL#{id} — 素材集・申請・審査の記録・取り下げ・利用の記録 USEDBY#"]
    d5["KEYSET・SIGNKEY・PUBLICATION — 鍵セット・署名鍵・公開の記録"]
    d6["AUDIT#{yyyy-mm} — 操作の記録（消さない）"]
    d7["NOTICE#{id} — 送ったメールの印（30 日）"]
  end
  subgraph S3["S3"]
    s1["受付用: intake/・intake-col/（結果の出ないものは 30 日）・archive/・archive-col/（決着した申請のファイル、90 日）"]
    s2["公開用: pkg/・icons/・col/（変わらない）・trial/（7 日）・v1/・.well-known/"]
    s3["記録用: samples/（見本用のプロンプト）・reviews/（見本）・published/（公開したリスト）"]
    s4["画面用: SPA のファイル"]
  end
```

- 状態を変える書き込みは、操作の記録と同じトランザクションで書く。変更には `If-Match`（`rev`）が要る
- GSI1 は「持ち主ごとの一覧」と「対象ごとの操作の記録」、GSI2 は疎なインデックスで「審査待ち」「リストに載せるもの」「取り下げ」「移し替え待ち」「チャンネル提供者の一覧」
- 項目と属性の一覧は [DM-001](data-model.md)

## 図 7 · メールと警報

```mermaid
flowchart LR
  API["管理 API<br/>判定・取り下げ・移し替え<br/>素材集の更新・利用許諾の縮小のあと"] -->|知らせ| Q["SQS"]
  PF0["公開の Lambda<br/>外部の素材の不具合"] -->|知らせ| Q
  Q --> N["通知の Lambda"]
  N -->|宛先: Cognito で確認済みのアドレス| SES["SES<br/>（本番は noreply@yorisoi-guide.com）"]
  N -->|送った・送れなかった| AUD["操作の記録"]
  Q -->|3 回失敗| DLQ["デッドレターキュー"]
  DLQ --> AL["警報（SNS）"]
  PF["公開の Lambda"] -->|失敗 / 2 日成功なし| AL
  AL --> MAIL["運営のメール<br/>（本番は alerts@yorisoi-guide.com）"]
```

- メールが送れなくても操作は成功させる。開発用はドメインがないので送らず、送る内容を記録するだけ。本番はドメイン `yorisoi-guide.com` の SES から送る（A-25）
- 警報は 3 つ: 公開の失敗、2 日間公開が成功していない、メールが送れずデッドレターキューに入った

## 図 8 · 環境と費用

| | 開発用（dev） | 本番（prod） |
|---|---|---|
| AWS アカウント | 140023390410（ap-northeast-1） | 開発用と同じアカウントに `-prod` のスタックを並べる（A-2）。別のアカウントに移す条件は未決事項 No.9 |
| 名前 | AWS の名前のまま | `yorisoi-guide.com` のサブドメイン（A-24） |
| スタックの削除の保護 | なし | あり（4 つのスタック） |
| ルート鍵 | 開発者の端末（`~/.yorisoi-console/dev/`） | オフラインの端末と USB メモリ 2 本（[鍵の手順書](../operations/keys.md)） |
| 一覧のカーソルの鍵 | 配備のたびに作る（環境変数） | Secrets Manager |
| WAF | なし | 1 つのウェブ ACL をユーザープール・中継・スタジオで共用（A-28） |
| DynamoDB のポイントインタイムリカバリ | なし | あり |
| ログの保持 | 14 日 | 期限なし |
| メール | 記録だけ（`notify: log`） | SES（`noreply@yorisoi-guide.com`、A-25） |
| 警報・知らせの宛先 | 開発者の Gmail | `alerts@yorisoi-guide.com`（A-27） |
| 費用の上限の通知 | 月 5 USD | タグ `environment=prod` に月 60 USD、アカウント全体に月 80 USD（A-27） |
| 運営の AI の月の予算 | 10 USD | 30 USD（A-27） |
| 決まった時刻の実行 | 承認済みのリストの公開（毎日）だけ。タイル・台帳の候補・季節の観測・回数の分布は手で動かす（A-30） | すべて |
| スポットのタイルの範囲 | 東京（島を除く）と神奈川を囲む長方形。1 vCPU・4GB（A-30） | 日本。4 vCPU・16GB |
| アプリ | デバッグ版がつなぐ。開発用のリストを内蔵する（A-29） | リリース版（内部テスト・クローズドテストを含む）がつなぐ。本番のリストを内蔵する（A-29） |

配備の手順は [docs/operations/deploy.md](../operations/deploy.md)、鍵の手順は [docs/operations/keys.md](../operations/keys.md)、費用は [docs/operations/cost.md](../operations/cost.md)。

## 図 9 · その場の素材: 管理の面から、別のスタックのスタジオ・一言を扱う

スタジオ（platform [REQ-STUDIO](https://github.com/duwenji/yorisoi-platform/blob/main/docs/requirements/REQ-STUDIO.md)）は別のスタック `YorisoiLocalMaterials-<env>` にあり、アプリはその API を直接呼ぶ（[DES-013](DES-013-studio.md)）。管理システムは、配備のときに Parameter Store からスタジオの表・バケット・確認の Lambda の名前を読み、素材提供者のスタジオと運営の対応を受け持つ。

```mermaid
flowchart LR
  PUB["素材提供者<br/>承認の申し込み・スタジオを作る・数を見る"] --> CAPI["管理 API の Lambda<br/>api/src/console/studio.ts"]
  OP["運営<br/>承認・申し出・通報・締め出し・置けない区画"] --> CAPI
  CAPI -->|承認の項目 PUB#…/STUDIO| CDDB[("管理システムの DynamoDB")]
  CAPI -->|スタジオ・運営の列・締め出し| SDDB[("スタジオの DynamoDB")]
  PUB -->|署名付き POST で音声| INT[("受け取り用 S3<br/>uploads/")]
  CAPI -->|載せる| CHK["スタジオの確認の Lambda<br/>長さ・形式 → Transcribe → 運営の AI"]
  CHK --> INT
  CHK -->|通ったら写す| AUD[("配信用 S3<br/>studios/")]
  CHK -->|live・returned| SDDB
  AUD --> CDN["CloudFront"]
  APP["アプリ<br/>（アプリ利用者の端末）"] -->|中継のトークン| SAPI["スタジオの API<br/>一言を置く・区画の一覧・反応・通報・ブロック"]
  SAPI --> SDDB
  APP -->|音声| CDN
  SAPI -->|通報で止めた| BUS["EventBridge<br/>Studio Reported"] --> MAIL["管理システムの通知のキュー<br/>素材提供者へのメール"]
  SAPI -->|一言の確認| AI["Bedrock（中継と同じモデル・予算）"]
  CHK --> AI
```

- 提供者は、運営がスタジオを出すことを承認したあと、スタジオごとの審査なしに自分の責任で載せる。確認に当たったスタジオは提供者に返り、提供者が申し出ると運営が決める
- 一言は事前の審査がない。確認の Lambda（一言はスタジオの Lambda の中）と通報で守り、3 台から通報されると隠れて運営の列に入る
- 配備の順番は 中継 → スタジオ → 管理システム（スタジオは中継の表、管理システムはスタジオの表を Parameter Store から読む）。手順は [スタジオの手順](../operations/studio.md)

## 関連する文書

- 使い方: [利用ガイド](../manual/README.md)（運営・チャンネル提供者・素材提供者・素材提供者・開発と保守）
- 設計の決定: [ARCH-001](architecture.md)、データ: [DM-001](data-model.md)、管理 API: [API-001](../contracts/console-api.md)
- 実装ごとの設計: [DES-001](DES-001-publisher.md)（公開）〜 [DES-006](DES-006-transfer-notify.md)（鍵の移し替えとメール）、素材集は [DES-007](DES-007-materials-review.md)（機械審査）〜 [DES-010](DES-010-materials-screens.md)（画面）、スタジオは [DES-013](DES-013-studio.md)
- アプリとの境界: [platform API-CHANNEL-LIST](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-CHANNEL-LIST.md)（リスト）・[platform API-CHANNEL-PACKAGE](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-CHANNEL-PACKAGE.md)（パッケージ）・[platform API-MATERIALS](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-MATERIALS.md)（素材集）

## 決まり

管理システムを AWS のサーバーレス構成で作り、承認済みチャンネル・リストを S3 と CloudFront で公開する決まりです。

### 前提

| No. | 論点 | 決定 |
|---|---|---|
| D-1 | 署名の大きさの制限 | KMS の Ed25519 は一度に 4,096 バイトまでしか署名できない。リストは本体の SHA-256 を含む要約に署名する（platform API-CHANNEL-LIST P-8）。アプリは Tink だけで確かめられる |
| D-2 | ログイン | Amazon Cognito |
| D-3 | チャンネル提供者の鍵をなくしたとき | 運営の判断で別の鍵に移す救済策を作る（platform CHANNELS C-11、platform API-CHANNEL-LIST P-9） |
| D-4 | 審査で AI に話させる見本 | 運営の API キーで、ブラウザから AI を呼ぶ。キーはサーバーに送らない |
| D-5 | AWS アカウントとリージョン | 開発用と本番を同じアカウントに置き、スタックの名前で分ける（A-2）。リージョンは ap-northeast-1 |
| D-6 | 準拠テストの置き場所 | 任意のリストの公開 URL に対して流せるテストを、本リポジトリに置く |
| D-7 | チャンネル提供者の登録 | 誰でも登録できる（招待制にしない）。悪用への備えは A-18 |

### 構成

| No. | 論点 | 決定案 |
|---|---|---|
| A-1 | リポジトリ | モノレポにする。`web/`（SPA）、`api/`（Lambda、TypeScript）、`validator/`（機械審査の Lambda、Kotlin）、`infra/`（AWS CDK、TypeScript）、`tools/root-key/`（ルート鍵の CLI）、`conformance/`（platform API-CHANNEL-LIST の準拠テスト） |
| A-2 | AWS アカウント | 開発用と本番は**同じアカウント**（140023390410、SSO プロファイル `sanpo-dev`。AWS Organizations の管理アカウント）に置き、スタック・Parameter Store・Secrets Manager・KMS の別名の名前に環境（`dev`・`prod`）を入れて分ける。新しいアカウント・権限・bootstrap・Bedrock の申告が要らず早く始められるため。ap-northeast-1 に置き、CloudFront の証明書だけは ACM の us-east-1 に置く（CloudFront の決まり）。管理アカウントには SCP が効かないので、本番は次で守る: ① 本番の 4 つのスタックに削除の保護を付け、データの表・バケットは消さない設定にする ② 本番の配備は `-c env=prod` を付けたときだけ、`cdk diff` で置き換え（replace）と削除が出ていないことを見てから行う ③ CloudTrail の証跡で資源の削除・変更を残す ④ ルートユーザーに MFA を付け、普段は SSO だけを使う ⑤ 開発で AI をたくさん呼ぶときは、本番の利用者と Bedrock の上限を取り合うことを意識する。アカウントの守りは A-26。本番を別のアカウントに移す条件は未決事項 No.9。開発用は別のルート鍵を持つ別のリストにし、アプリには内蔵しない（デバッグビルドで設定から足して使う） |
| A-3 | API | API Gateway の HTTP API。Cognito の JWT で認可する。Lambda は Node.js（TypeScript）。運営だけの操作は、JWT のグループ（`operator`）を Lambda の中でも確かめる |
| A-4 | ログイン | Cognito の 1 つのユーザープールに `operator` と `publisher` のグループを作る。**MFA（TOTP）は全員に必須**（Cognito の MFA はユーザープール単位でしか決められないため）。チャンネル提供者は誰でもメールアドレスで登録でき（D-7）、確認が済むと post-confirmation トリガーが `publisher` グループに入れる。運営は管理者が作り `operator` グループに入れる（登録からは運営になれない）。ログインの画面は Cognito のマネージドログイン（v2）、SPA は認可コード + PKCE の公開クライアント（シークレットなし） |
| A-5 | チャンネル提供者の鍵の紐づけ | チャンネル提供者のアカウントID（`sg1…`）は、管理システムが出す一度きりの文字列にチャンネル提供者の鍵で署名させ、持ち主であることを確かめてから Cognito のユーザーに紐づける。チャンネル提供者の秘密鍵はサーバーに送らない。パッケージへの署名（platform API-CHANNEL-PACKAGE F-6）は、SPA のブラウザ内（WebCrypto の Ed25519）か CLI で行う |
| A-6 | データ | DynamoDB の 1 テーブル（ポイントインタイムリカバリを有効にする）。持つものは、チャンネル提供者、チャンネル、版（申請の状態）、審査の記録、公開の記録（`seq`）、鍵セット、試用チケット、操作の記録。パッケージ・アイコンは DynamoDB に入れず S3 に置く |
| A-7 | 公開 | 公開用の S3 バケット（非公開。CloudFront の OAC からだけ読める）を、独自ドメインの CloudFront で配信する。API Gateway は通さない（platform API-CHANNEL-LIST P-7: 管理システムが止まってもアプリは動く）。置くものは `/.well-known/sanpo-channels`、`/v1/channels.json`、`/pkg/{sha256}.zip`、`/icons/{sha256}.png`、`/trial/{sha256}.zip`。パッケージとアイコンは中身のハッシュを名前にして `immutable` で長くキャッシュし、リストと検出の文書は短く（5 分）キャッシュする。書き込めるのは公開の Lambda だけ |
| A-8 | 署名鍵 | KMS の `ECC_NIST_EDWARDS25519`（`SIGN_VERIFY`、鍵は取り出せない）で、`ED25519_SHA_512`・`MessageType: RAW` で署名する。署名するのは、リストの要約と試用チケットだけ（どちらも 4,096 バイト未満）。`kms:Sign` を許すのは、公開の Lambda と試用チケットの Lambda のロールだけ（キーポリシーで縛る）。署名鍵は半年ごとに新しい KMS 鍵を作って入れ替え、鍵セットの有効期間（1 年以内）と重ねる |
| A-9 | ルート鍵 | `tools/root-key` の CLI で、ネットワークにつながない端末で作り、鍵セットに署名する。秘密鍵は複数の場所にオフラインで保管する。署名した鍵セットは運営の画面から登録し、Lambda がルート鍵の公開鍵（設定に固定）で署名を確かめてから公開する |
| A-10 | 公開の処理 | 公開の Lambda は、承認・取り下げ・鍵セットの登録のときと、毎日 1 回（EventBridge Scheduler）動く。同時に 1 つしか動かないようにし（予約同時実行数 1）、`seq` は DynamoDB の条件付き書き込みで必ず増やす。本体を作り、要約を KMS で署名し、S3 に置き、CloudFront のリストと検出の文書のキャッシュを消す。毎日の作り直しで、`expiresAt`（14 日）が切れる前に必ず新しいリストを出す |
| A-11 | 機械審査 | チャンネル提供者は、署名付きの URL で受付用の S3 バケット（公開しない）にパッケージを上げる（チャンネル 2MB・素材集 20MB の上限を URL の条件で縛る）。上がったら、機械審査の Lambda（Java 21）が yorisoi-platform の `core-format` を使って platform API-CHANNEL-PACKAGE の確認の手順 1〜10 を行い、結果をエラーコードのまま DynamoDB に残す。アプリと同じコードで確かめるので、審査とアプリの判定がずれない |
| A-12 | 承認したパッケージの公開 | 承認したときに、受付用のバケットから公開用のバケットの `/pkg/{sha256}.zip` へ写す。承認前のパッケージは公開しない（試用チケットの分を除く） |
| A-13 | 試用チケット | 発行するとき、パッケージを公開用のバケットの `/trial/{sha256}.zip` に写し、7 日で消す（S3 のライフサイクル）。チケットは KMS で署名し、SPA で QR コードにして見せる |
| A-14 | 審査の見本 | 運営の画面が、運営の API キーでブラウザから直接 AI を呼び、platform API-CHANNEL-PACKAGE のとおりにプロンプトを組み立てて場面ごとの見本を作る。キーはブラウザのメモリ（またはタブを閉じれば消える保存場所）にだけ置く。SPA の CSP で、通信先を自分の API と AI の API に限る |
| A-15 | チャンネル提供者の鍵の移し替え | チャンネル提供者が画面から新しい鍵の紐づけ（A-5 と同じ方法）と移し替えを申し出る → 運営が、鍵とは別の経路（登録済みの連絡先など）で本人確認する → 承認すると、チャンネル提供者が新しい鍵に変わり、移し替えを記録する。次の版から新しい鍵の署名が要り、リストには `publisherChange` を載せる（platform API-CHANNEL-LIST P-9）。漏れたときは、古い鍵で署名された承認待ちの版を差し戻し、必要なら公開中の版を取り下げる |
| A-16 | 監査と監視 | 状態を変える操作（申請・承認・差し戻し・取り下げ・移し替え・鍵セットの登録）は、だれが・いつ・何を・理由を DynamoDB の操作の記録に残す。KMS の署名は CloudTrail に残る。CloudWatch で、公開の失敗と、公開中のリストの `expiresAt` まで 3 日を切ったことを運営に知らせる |
| A-18 | 登録を開くことへの備え（D-7） | ① Cognito のユーザープールに AWS WAF を付け、登録・ログインの要求を送信元ごとに回数で制限する ② API Gateway のルートごとに流量を制限する ③ チャンネル提供者ごとの上限を Lambda で守らせる（例: チャンネル 50 つ、審査待ちの版 1 チャンネルにつき 1 つ、試用チケット 1 日 10 枚。値はデータモデルで決める） ④ 運営がチャンネル提供者を停止できる（停止中は申請・試用チケットを受け付けない。公開中のチャンネルは取り下げで別に扱う） ⑤ 機械審査に落ちた版は運営の審査待ちに入れない。チャンネル提供者が鍵を紐づける（A-5）までは申請できない |
| A-19 | チャンネル提供者への通知 | 判定・取り下げ・鍵の移し替えの結果を、Amazon SES でメールする（API-001 C-14）。API の Lambda は、状態を変えるトランザクションのあとに通知の要求を SQS に入れ、通知の Lambda が SES で送る。送れなければ再送し、それでも失敗したらデッドレターキューに入れて運営に知らせる（操作そのものは失敗にしない）。送信元は独自ドメイン（未決事項 No.1）で DKIM・SPF・DMARC を設定する。本番のアカウントは SES のサンドボックスの解除を申請する。バウンスと苦情は SES の構成セットから EventBridge で受け取りの Lambda に渡し、操作の記録に残す（DES-006 J-13） |
| A-20 | エコシステム（platform ECOSYSTEM E-17・E-18・E-25・E-26、DES-011） | 管理システムとリストはエコシステムで 1 つ（アプリごとに分けない）。アプリは端末で絞り込む。機械審査は共通の `core-format` だけで確かめ（一覧にない値を拒む）、アプリごとの除外はしない。リストにはアプリごとの必要な版（`minAppVersions`）を載せる。審査の見本は過ごし方ごとの代表アプリのプロンプト・パックで作り（`walk` は SanpoGuide、`travel` は TabiGuide）、代表アプリのない過ごし方は見本を作らず語り手の文章を人が読む |
| A-17 | 配備 | AWS CDK（TypeScript）で配備する。いまは開発用も本番も手元から、SSO のプロファイルで `cdk diff` を見てから `cdk deploy` する（本番は A-2 ②）。スタックの順番は、中継 → タイル → スタジオ → 管理システム（中継 → スタジオ → 管理システムは Parameter Store で名前を読む順、DES-013 K-2。管理システムはタイルのバケットに台帳を置く、DES-015 W-12）。本番では、ルート鍵の公開鍵を渡す、タイルの Docker のイメージを作る、1 回目のタイルを動かすなど、手で確かめる操作が多い。GitHub Actions から OIDC で配備し本番は承認つきにするかは未決事項 No.7 |
| A-21 | 運営の AI の中継（platform API-AI-RELAY） | 管理システムと同じアカウントに、別のスタック `YorisoiAiRelay-<env>`（別の CDK アプリ `infra/bin/relay.ts`）で置く。API Gateway は AWS WAF を付けられる REST API にする（HTTP API には付けられない）。Lambda（`api/src/relay/`）が Bedrock のモデルを、日本の中で処理する形（東京リージョンのモデルか jp 推論プロファイル）で、ロールで呼ぶ（Converse API）。呼べるモデルは設定の一覧（DeepSeek V3.2・Claude Haiku 4.5・Qwen3 235B A22B 2507・Kimi K2.5）に限り、どれを使うかと 1 日の上限・月の予算は Parameter Store に置く（配備し直さずに切り替える）。月の費用は中継がトークン数から足し上げ、予算に達したらその場で止める（AWS Budgets は反映が遅いため使わない）。手順は [運営の AI の手順](../operations/ai-relay.md) |
| A-22 | 運営のスポットのタイル（platform API-SPOT-TILES） | 管理システムと同じアカウントに、別のスタック `YorisoiSpotTiles-<env>`（別の CDK アプリ `infra/bin/tiles.ts`）で置く。S3 のバケットを CloudFront（OAC、アクセスログなし）で配り、範囲外のタイルが 404 になるようバケットの一覧も許す。毎週、EventBridge Scheduler が ECS Fargate のタスク（`tiles/`。osmium-tool・pyosmium）を動かし、Geofabrik の日本の抽出からタイルを作って、中身が変わったものだけ上げる。スポットには、結び付いた Wikidata の項目の値を入れる（platform REQ-WIKIDATA。版が変わった項目だけを API で取り、取った項目はバケットの配信しない場所に残す）。前回より 1 割を超えて減ったら上げずに止め、運営に知らせる。VPC は公開サブネットだけで NAT は置かない。手順は [スポットのタイルの手順](../operations/spot-tiles.md) |
| A-23 | スタジオ（platform MATERIALS・API-LOCAL-MATERIALS、DES-013） | 管理システムと同じアカウントに、別のスタック `YorisoiLocalMaterials-<env>`（別の CDK アプリ `infra/bin/local-materials.ts`）で置く。API Gateway は AWS WAF を付けられる REST API にする。トークン・運営の AI のモデルと月の予算は中継のものを使い、中継の表と Parameter Store を読む（費用は中継の月の合計に足す）。一言・スタジオは DynamoDB の表に、スタジオの音声は S3 に置いて CloudFront で配る。スタジオの音声は Amazon Transcribe で文字に起こして確かめる。配備は中継 → スタジオ → 管理システムの順 |
| A-24 | 独自ドメイン | 本番は **`yorisoi-guide.com`**（Route 53 で同じアカウントに登録、ホストゾーンも同じアカウント）のサブドメインで答える。アプリに組み込む URL はすべて独自ドメインにする（CloudFront や API Gateway の名前を組み込むと、スタックを作り直したときにアプリの更新が要り、古い版が動かなくなるため）。`relay.`（中継の REST API、ステージを直下に置く）・`tiles.`（タイル・歌・台帳の CloudFront）・`local.`（スタジオの REST API）・`audio.`（スタジオの音声の CloudFront）・`channels.`（承認済みチャンネル・リスト）・`console.`（運営の画面）。証明書は `*.yorisoi-guide.com` を us-east-1（CloudFront）と東京（API Gateway）に 1 枚ずつ、スタック `YorisoiCerts-prod` が作る。TLS は 1.2 以上。開発用は独自ドメインを付けない。手順は [配備の手順](../operations/deploy.md)「本番の名前と証明書」 |
| A-25 | メール | **送る**: SES の送信元は `noreply@yorisoi-guide.com`（DKIM・SPF・DMARC。DMARC は `p=none` で集計の報告は受けない）。**受ける**: `contact@`（案内文書の `contact`。通報・権利の申し立て）と `alerts@`（警報・予算・アカウントの知らせ）の 2 つだけを SES で受け、迷惑メール・ウイルスの判定に通ったものを S3（30 日）に置いて、Lambda で転送先の Gmail に送り直す（差出人は受けたアドレス、`Reply-To` は元の差出人）。ほかの宛先は断る。`contact@` の名前での返信は、Gmail の「別のアドレスから送信」に SES の SMTP を登録して行う（IAM ユーザー 1 つ、`contact@` からの `ses:SendRawEmail` だけ）。スタック `YorisoiMail-prod`（本番だけ）。個人の Gmail は表に出さない。運営が 2 人になったらメールボックスの契約に移す（MX を変えるだけ） |
| A-26 | アカウントの守り | A-2 に加えて、S3 の公開をアカウント全体で防ぐ（Block Public Access）、IAM Access Analyzer（外からのアクセス）、ルートユーザーのログインと IAM の変更の知らせ、コストの異常の検出、GuardDuty（基本の検出と S3 の保護。開発用の資源も一緒に見る）を有効にし、知らせはすべて `alerts@` に送る。スタック `YorisoiAccountGuard`（東京と us-east-1。ルートのログイン・IAM の変更は us-east-1 に届く）が知らせのルールと SNS を作る。アカウントに IAM ユーザーは置かず、人の操作は SSO だけにする（例外は A-25 の SMTP）。Security Hub・Config・Inspector・Macie・Detective は入れない（1 人で回すには知らせが多く、月 5〜15 USD 増える）。運営が 2 人になったとき、または本番を移すとき（未決事項 No.9）に考え直す |
| A-27 | 監視と予算 | 本番の各スタックの警報（中継 4・タイル・スタジオ 4・管理システム 2）と予算の知らせは `alerts@yorisoi-guide.com` に送り、配備のあと SNS の確認のリンクを開く。AWS Budgets は、タグ `environment=prod` に月 60 USD、アカウント全体に月 80 USD で、実績 80%・予測 100% で知らせる（コスト配分タグ `environment`・`project` を有効にする）。運営の AI の月の予算（中継の `monthlyBudgetUsd`）は本番 30 USD から始め、日ごとの回数の分布を見て上げる。費用の見込みは [費用](../operations/cost.md) |
| A-28 | 本番の WAF | 本番のウェブ ACL は 1 つ（東京のリージョン）にし、ユーザープール・中継・スタジオにつなぐ。中継のスタックが作って ARN を Parameter Store に置き、スタジオと管理システムがそれを読んでつなぐ（`infra/lib/waf.ts`）。送信元ごとの回数の制限は、要求の宛先（Host）で絞ったルールを用途ごとに置いて分ける（5 分 300 回、A-18・A-21・A-23）。Amazon の IP の評判のルールも付ける。費用は [費用](../operations/cost.md)「本番の WAF」 |
| A-30 | 開発用の環境は使うときだけ動かす | 開発用は、アプリを試すときに要るものだけを、要るときに手で動かす（時間と費用を減らすため）。① 決まった時刻の実行は、承認済みのリストの公開（毎日。リストの有効期間 14 日を保つため）だけを残し、スポットのタイル（毎週）・台帳の候補（毎年）・季節の観測（毎時）・回数の分布（毎日）のスケジュールは無効にして置く（`tiles-config.ts`・`relay-config.ts` の `scheduled`）。動かし方は [スポットのタイルの手順](../operations/spot-tiles.md)「いま作る」・[運営の AI の手順](../operations/ai-relay.md)「回数の分布を見る」 ② スポットのタイルは関東の抽出を東京（島を除く）と神奈川を囲む長方形（`bbox`）に切って作り、自治体のイベント一覧・観光施設と文化財の一覧・位置参照情報（町名の読み・自治体の位置）も東京・神奈川（JIS 13・14、`prefectures`）の分だけ読む ③ タイルのタスクは 1 vCPU・4GB。長方形の外で試すときは、本番を使うリリース版で試す |
| A-29 | アプリに内蔵するリスト | SanpoGuide・TabiGuide は、デバッグ版に開発用のリスト（`https://d32t2reyxml47d.cloudfront.net`）、リリース版に本番のリスト（`https://channels.yorisoi-guide.com`）の URL とリストIDを組み込み、利用者が入力しなくても一覧に出す（[platform API-CHANNEL-LIST「内蔵のリスト」](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-CHANNEL-LIST.md#内蔵のリスト)）。本番のリストに載るのは運営が承認したものだけなので、運営以外のチャンネルを本番で受け付け始める（未決事項 No.8）までは、運営は開発者本人のチャンネル（yorisoi-channels）だけを本番で承認する |

```mermaid
flowchart LR
    subgraph U["利用者"]
        PUBU["チャンネル提供者"]
        OPU["運営"]
    end
    subgraph AWS["AWS（ap-northeast-1）"]
        WEB["CloudFront + S3<br/>SPA"]
        COG["Cognito"]
        API["API Gateway<br/>HTTP API"]
        L["Lambda（API）"]
        DB[("DynamoDB")]
        IN[("S3 受付用")]
        V["Lambda（機械審査）<br/>core-format"]
        PUBL["Lambda（公開）"]
        SCH["EventBridge<br/>Scheduler（毎日）"]
        KMS["KMS<br/>署名鍵 Ed25519"]
        OUT[("S3 公開用")]
        CDN["CloudFront<br/>独自ドメイン"]
    end
    ROOT["ルート鍵<br/>（オフライン）"]
    AI["AI の API"]
    APP["SanpoGuide・TabiGuide"]

    PUBU --> WEB
    OPU --> WEB
    WEB --> COG
    WEB -- "JWT" --> API --> L --> DB
    PUBU -- "署名付き URL" --> IN --> V --> DB
    L --> PUBL
    SCH --> PUBL
    PUBL --> KMS
    PUBL --> OUT --> CDN
    ROOT -. "鍵セット（入れ替え時）" .-> OPU
    OPU -. "運営の API キー" .-> AI
    CDN -- "HTTPS（静的ファイル）" --> APP
```

## 制約

- KMS の Ed25519 で一度に署名できるのは 4,096 バイトまで。要約の大きさはこれを超えないこと（platform API-CHANNEL-LIST V-15）
- CloudFront の証明書は us-east-1 の ACM に置く必要がある
- ブラウザから AI を直接呼べるかは、AI のサービスごとに違う（CORS の対応）。対応しないサービスは見本の作成に使えない
- 公開用のバケットに置いた試用のパッケージは、URL を知っていれば誰でも取得できる（名前はパッケージの SHA-256 なので推測しにくいが、秘密ではない）

## 見直しの条件

- 運営が複数になったとき（承認を 2 人にする、権限を分ける）
- 申請が増えて、審査の見本を作る AI の費用や手間が問題になったとき（サーバー側で作る、など）
- AWS KMS の制限が変わったとき、または platform API-CHANNEL-LIST の署名の形が変わったとき
- チャンネル提供者から、画面ではなく API（CI からの申請など）を求められたとき
- 登録や申請の悪用で、審査待ちや費用（WAF・Cognito）が問題になったとき（招待制や審査付きの登録に切り替える）

## 未決事項・リスク

| No. | 内容 | 決める時期 |
|---|---|---|
| 2 | チャンネル提供者向けの API（CI からの申請など）を用意するか | 要望が出たとき |
| 4 | 見本の作成に使う AI のサービスのうち、ブラウザから呼べるもの（審査基準 2.7 は 2 つ以上で試すことを求める） | 審査の運用を始めるとき |
| 5 | 鍵の移し替えの本人確認で、何を「鍵とは別の経路」とするか（登録済みの連絡先、チャンネル提供者のウェブサイトなど） | 第三者のチャンネルの公開の前 |
| 7 | 配備を GitHub Actions に移すか（OIDC、本番は environment の承認つき）。本番に出すものの選び方（main と本番のタグ、または dev と main のブランチ）も一緒に決める | 手元からの配備が負担になったとき |
| 8 | 本番の管理システムで運営以外のチャンネルを受け付け始める時期。内蔵のリスト（A-29）には関わらない。審査の体制（運営 1 人・5 日目安）と No.9 も一緒に考える | 運営以外のチャンネルを本番で承認したくなったとき |
| 9 | 本番を組織のメンバーアカウントに移す条件。次のどれかに当たったら移す: 本番で Bedrock の上限による失敗（`ThrottlingException`）が出た、運営や開発に 2 人目が加わる、第三者のチャンネルを本番で受け付け始める、たっぷりプランを売り始める。移すときは DynamoDB のデータ（購入・一言など）を写し、KMS の署名鍵は新しいアカウントで作って鍵セットに足し、ドメインはアカウントの間で移す（URL は変わらない） | 条件に当たったとき |
| 10 | 東京リージョンが止まったときの備え（今はしない。中継・タイルが止まってもアプリは組み込みのチャンネルと Overpass で動く） | 利用者が増えたとき |

リスク:
- 開発と本番が同じアカウントにあるので、普段の作業の権限で本番に触れられる。`-c env=` の付け間違いや開発用の後片づけで本番の資源を消す・変えるおそれは、A-2 の守りで小さくするだけで、なくならない
- Bedrock の上限・Lambda の同時実行数などのアカウントの上限を、開発と本番で分け合う
- 本番に切り替える前の版のアプリ（SanpoGuide 1.24.0 まで）は開発用のスタックを使い続ける。開発用を作り直す・消すときは、テスターが古い版を使っていないかを Play Console で確かめる
- 本番のルート鍵をなくすと、内蔵のリスト（A-29）を使うアプリの更新が要る。写しの 2 本が読めることは確かめた。[鍵の手順](../operations/keys.md)のとおり別々に保管する
- 本番の中継の端末の鍵は Secrets Manager（`installKey: 'secret'`）にあり、配備しても変わらない。入れ替えると、全員のセッションと一言の持ち主の判定が切れる
- Open-Meteo の公開サーバーは非商用の利用に限られる。たっぷりプランを売り始める前に、有料の API かほかの手段に移す（エコシステム TODO「公開サーバーの負荷」）
