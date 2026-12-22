# 運営の AI（中継）の手順

運営の AI の中継（platform [API-AI-RELAY](https://github.com/duwenji/yorisoi-platform/blob/main/docs/contracts/API-AI-RELAY.md)）を配備し、モデル・上限・予算を変え、止める手順。中継は管理システムとは別のスタック（`YorisoiAiRelay-<env>`）で、別の CDK アプリ（`infra/bin/relay.ts`）から配備する。管理システムの SPA や鍵がなくても配備できる。

## 構成

| 部品 | 内容 |
|---|---|
| API Gateway（REST API、ステージ `api`） | `/v1/session/challenge`・`/v1/session`・`/v1/quota`・`/v1/generate`（話し手と手がかり作り）・`/v1/agent`（準備役。platform AGENT）・`/v1/plan`（たっぷりプランの購入の確認。R-15）・`/v1/refs`（参考の文章のないスポットの Wikipedia の記事を位置で探す。REQ-SPOT-REFERENCES F-29〜F-36）。本番は AWS WAF で送信元ごとに 5 分 300 回まで。ウェブ ACL は本番に 1 つで、中継のスタックが作り、スタジオと管理システムのユーザープールもつなぐ（[費用](cost.md)「本番の WAF」） |
| Lambda（`api/src/relay/`） | 端末の確認、回数、長さの確認、Bedrock の呼び出し。準備役は、中継が持つ道具の定義（`packages/protocol/src/agent-tools.v1.json`。platform の写しで、validator のテストで比べる）で Converse の `toolConfig` を組む。プロンプトと出力はログに書かない |
| Bedrock | 下の表のモデルを、日本の中で処理する形（東京リージョンのモデルか jp 推論プロファイル）で、Converse API で呼ぶ。Lambda のロールで呼び（キーを持たない）、ロールは表のモデルしか呼べない |
| 位置で記事を探す関数（タイルのスタックの Lambda、Python。`tiles/on_request.py`） | `/v1/refs` から呼ぶ。タイルのバッチと同じ確かめ方・文の整え方で、配信中の基本のタイルからスポットを読み、見つけた文を参考の文章の層（`v1/refs/{geohash}.json`）に書き足し、結果を `_state/refs-on-request/{geohash}.json` に残す（[スポットのタイル](spot-tiles.md)）。関数の名前は Parameter Store の `/yorisoi-spot-tiles/<env>/refs-function` から読むので、中継はタイルのスタックのあとに配備する |
| DynamoDB | nonce・トークン・1 日の回数（無料は端末ごと、たっぷりプランは定期購入ごと。7 日）・たっぷりプランの購入（購入トークンのハッシュ・商品・期限。期限から 30 日）・月の費用・日ごとの回数の分布（400 日）。どれも期限で消える |
| 日ごとの集計（Lambda `api/src/relay/usage-handler.ts`、毎日 0 時 30 分） | 前の日の端末ごとの回数から、端末を区別しない分布だけを残し、CloudWatch のメトリクスにも出す（[回数の分布を見る](#回数の分布を見る)）。開発用はスケジュールを無効にして置く（`relay-config.ts` の `scheduled`、ARCH-001 A-30） |
| Parameter Store | `/yorisoi-ai-relay/<env>/model`（話し手のモデル）・`/yorisoi-ai-relay/<env>/model-agent`（準備役のモデル）・`/yorisoi-ai-relay/<env>/model-hints`（手がかり作りのモデル）・`/yorisoi-ai-relay/<env>/model-review`（確かめる AI のモデル）・`/yorisoi-ai-relay/<env>/review-max-rounds`（作り直しの最大の回数）・`/yorisoi-ai-relay/<env>/daily-limit`（無料の 1 日の上限）・`/yorisoi-ai-relay/<env>/daily-limit-plus`（たっぷりプランの 1 日の上限）・`/yorisoi-ai-relay/<env>/monthly-budget-usd`（月の予算）・`/yorisoi-ai-relay/<env>/refs-on-request`（位置で記事を探すかどうかと 1 日の上限） |
| CloudWatch の警報 → SNS（メール） | 予算の 80%、予算に達して止まった、設定の値が正しくない、Bedrock の失敗が 5 分で 10 回 |

設定は `infra/lib/relay-config.ts` にある。開発用は Play Integrity を確かめず（AR-4）、WAF もない。

切り替えられるモデル（`relay-config.ts` の `models`）:

| 値 | Bedrock の ID | 処理する場所 | 単価（100 万トークンあたり、入力 / 出力） | 状態 |
|---|---|---|---|---|
| `deepseek-v3-2` | `deepseek.v3.2` | 東京 | 0.74 / 2.22 USD | 切り替え先。Bedrock での答えが遅く（数秒〜1 分）、中継の時間切れ（28 秒）を超えることがある |
| `qwen3-235b` | `qwen.qwen3-235b-a22b-2507-v1:0` | 東京 | 0.27 / 1.06 USD | 話し手・準備役・確かめる AI の既定 |
| `kimi-k2-5` | `moonshotai.kimi-k2.5` | 東京 | 0.72 / 3.60 USD | 手がかり作りの既定 |
| `haiku-4-5` | `jp.anthropic.claude-haiku-4-5-20251001-v1:0` | 東京・大阪 | 1.10 / 5.50 USD | 切り替え先。使う前に Anthropic のユースケースを申告する |

どれも開発用で呼べることを確かめた（準備役の道具の呼び出しも、2026-11-22 に 4 つとも確かめた。platform AGENT A-16）。どの用途にも、表のどのモデルでも選べる。表にないモデルを足すときは、`models` に足して配備する（ロールが呼べるモデルも一緒に増える）。単価は月の費用の足し上げに使うので、Bedrock の価格表の東京（推論プロファイルなら jp）の値を入れる。日本の外で処理するモデル・プロファイルは足さない（API-AI-RELAY R-5）。

## 配備

```sh
aws sso login --profile sanpo-dev
export AWS_PROFILE=sanpo-dev
cd infra
npx cdk -a "npx tsx bin/relay.ts" diff   -c env=dev
npx cdk -a "npx tsx bin/relay.ts" deploy -c env=dev
```

| 環境 | 中継の URL |
|---|---|
| 開発用 | https://teevxbmiaj.execute-api.ap-northeast-1.amazonaws.com/api/ |
| 本番 | https://relay.yorisoi-guide.com/ |

初めて配備すると、警報の宛先に SNS の確認メールが届く。リンクを開くまで警報は届かない。

本番は、配備の前に次を済ませる。

1. Haiku 4.5 に切り替えることがあるなら、Anthropic のモデルのユースケースを申告しておく
2. Play Integrity のサービス アカウントを作り、鍵を Secrets Manager に入れる（下の節）
3. たっぷりプランの購入の確認の鍵を Secrets Manager に入れる（下の節）

本番の月の予算（30 USD）と警報の宛先（`alerts@yorisoi-guide.com`）は `relay-config.ts` にある。本番は `AWS_PROFILE=sanpo-dev` のまま `-c env=prod` で配備する。

## モデル・1 日の上限・月の予算を変える

配備し直さずに Parameter Store の値を変える。中継は 5 分おきに読み直す。

```sh
# Git Bash ではパスの書き換えを止める
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/model --value haiku-4-5 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/model-agent --value deepseek-v3-2 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/model-hints --value haiku-4-5 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/model-review --value haiku-4-5 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/review-max-rounds --value 3 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/daily-limit --value 50 --overwrite
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/monthly-budget-usd --value 10 --overwrite
```

- モデルは用途ごとに上の表の値（API-AI-RELAY R-5）。準備役と手がかり作りの値は、消すと `relay-config.ts` の既定（`agentModel`・`hintsModel`）で動く。ほかの値では `relay-config.ts` の既定のモデルで動き、「設定の値が正しくない」の警報が届く。切り替える前に、そのモデルを呼べること（クォータ）を確かめる。呼べないと、すべての生成が `upstream_error` になる
- 1 日の上限は、無料（`daily-limit`、既定 30 回）もたっぷりプラン（`daily-limit-plus`、既定 200 回）も 5〜300 の整数（API-AI-RELAY R-2・R-14）。ほかの値では既定の回数で動き、「設定の値が正しくない」の警報が届く
- 月の予算は 0 より大きい数（USD）。正しくないときは `relay-config.ts` の値で動く
- 確かめる AI（platform TALK-QUALITY 第 2 部）: `model-review` は確かめる AI のモデル（既定 Qwen3、消すと既定）。`review-max-rounds` は作り直しの最大の回数で 0〜5 の整数（既定 3、0 は確かめない）。アプリは散歩・走行を始めるときにセッションか `GET /v1/quota` の応答 `review.maxRounds` で受け取るので、変えると 5 分後に始めた散歩・走行から効く。解説・雑談の応答の `reviewId` を付けた確かめと作り直しは、1 つにつき 2n + 1 回まで 1 日の回数に数えない（月の費用には入る。メトリクス `UncountedCalls`）
- その日の途中で上限を変えても、その日に使った回数はそのまま。新しい上限との差が残りになる
- CloudFormation は、`relay-config.ts` の値を変えて配備したときだけパラメータを書き換える。手で変えた値は、配備し直しても残る

## 位置で記事を探す（`/v1/refs`）

`/yorisoi-ai-relay/<env>/refs-on-request` の JSON で、探すかどうか（`on`）と、1 日に Wikipedia に聞くスポットの数の上限（全体 `daily`・端末ごと `perInstall`）を決める（platform REQ-SPOT-REFERENCES F-35・F-36）。配備した直後は止まっている（`on: false`）。止まっているあいだ、アプリには `status: off` を返す。

```sh
MSYS_NO_PATHCONV=1 aws ssm put-parameter --name /yorisoi-ai-relay/dev/refs-on-request --overwrite \
  --value '{"on":true,"daily":2000,"perInstall":100}'
```

- 本番で `on` にするのは、開発用でたまった結び付けを開発者が管理システムで読んでから（F-36・R-5）
- 正しくない値では止まり、「設定の値が正しくない」の警報が届く
- 端末ごとの数は、前に調べたスポットを答えるときも数える。全体の数は、Wikipedia に聞いたときだけ数える。解説の 1 日の回数には数えない
- メトリクス: `RefsAsked`（Wikipedia に聞いた）・`RefsKept`（残した結果を答えた）・`RefsFound`・`RefsNone`・`RefsLimitReached`。関数のログ（`RefsOnRequestLogs`）に失敗が出る

## 予算に達したとき

月の費用（呼び出しごとのトークン数 × `relay-config.ts` の単価の合計）が予算に達すると、中継は `relay_paused` を返し、アプリは定型文で続ける。月が変われば（日本時間）自動で戻る。その月のうちに戻すなら、予算の値を上げる。

費用は、そのとき使っているモデルの単価で中継が自分で足し上げる。AWS の請求は反映が遅く、その間に使われすぎないようにするため。実際の請求は、請求の画面でタグ `project=yorisoi-ai-relay` と Bedrock の明細で確かめる。

## すぐに止める

予算に関係なく止めるときは、Lambda の同時実行数を 0 にする。アプリはエラーを受けて定型文で続ける。

```sh
aws lambda put-function-concurrency --function-name <Relay の関数名> --reserved-concurrent-executions 0
# 戻す
aws lambda delete-function-concurrency --function-name <Relay の関数名>
```

## Play Integrity の鍵（本番）

1. Google Cloud のプロジェクトを Play Console のアプリにつなぐ（Play Console → アプリの完全性 → Play Integrity API）
2. そのプロジェクトでサービス アカウントを作り、JSON の鍵を作る。役割は要らない（Play Integrity API の呼び出しはプロジェクトのつながりで許される）
3. 鍵を Secrets Manager に入れ、手元の JSON は消す

```sh
aws secretsmanager create-secret --name yorisoi-ai-relay/prod/play-integrity --secret-string file://service-account.json
```

鍵を入れ替えるときは、新しい鍵で `put-secret-value` し、Lambda の新しいコンテナが読むまで（長くて数時間）古い鍵を残してから Google Cloud で古い鍵を消す。

## たっぷりプランの購入の確認の鍵

中継は、アプリが `POST /v1/plan` で送った購入トークンを Google Play Developer API で確かめ、承認する（platform API-AI-RELAY R-15〜R-20）。鍵がないうちは `/v1/plan` が `upstream_error` を返し、アプリは無料のまま動く。開発用と本番で別の鍵にし、配信に使う鍵（SanpoGuide の `tools/play.mjs`）とも分ける（R-20）。

1. Google Cloud のプロジェクトで、サービス アカウント（例: `yorisoi-ai-relay-billing-dev`）を作り、JSON の鍵を作る。Google Cloud の役割は要らない。プロジェクトで Google Play Android Developer API を有効にする
2. Play Console → ユーザーと権限 → 新しいユーザーを招待 で、サービス アカウントのメールを入れる。アプリの権限で、SanpoGuide に「財務データ、注文、解約アンケートの回答を表示」と「注文と定期購入の管理」だけを付ける
3. 鍵を Secrets Manager に入れ、手元の JSON は消す

```sh
MSYS_NO_PATHCONV=1 aws secretsmanager create-secret --profile sanpo-dev --region ap-northeast-1   --name yorisoi-ai-relay/dev/play-billing --secret-string file://service-account.json
```

PowerShell では頭の `MSYS_NO_PATHCONV=1` を外し、`file://C:/…/service-account.json` と `//` と `/` で書く（`file:C:\…` だとパスの文字列がそのまま入る。そのときは中継は動き続け、`/v1/plan` だけが `upstream_error` になり、「設定の値が正しくない」の警報が届く）。Lambda は、新しいコンテナで鍵を読む。入れたあとは配備し直すか、数時間待つ。Play Console の権限は、付けてから効くまで 1 日ほどかかることがある（それまでは Google が 401・403 を返し、`/v1/plan` は `upstream_error`）。

開発用の中継はライセンス テスター（Play Console → 設定 → ライセンス テスト）の試し購入も受け、本番は受けない（R-19）。商品 `plus` とその基本プラン（`monthly`・`yearly`）は、SanpoGuide の Play Console の手順（`docs/play-console.md`）で作る。

## 回数の分布を見る

アプリ利用者 1 人の 1 日あたりの回数（platform value-proposition H-9）を見る。端末ごとの回数は 7 日で消えるので、毎日 0 時 30 分（日本時間）に、前の日の分布を `USAGE` / `DAY#{日付}` に残す（400 日）。中身は次のとおりで、インストール ID は入らない。

| 項目 | 内容 |
|---|---|
| `installs` | その日に運営の AI を使った端末の数 |
| `calls` | 回数の合計 |
| `median`・`p90`・`max` | 端末ごとの回数の中央値・90% の値・最大 |
| `limit`・`atLimit` | 集計したときの 1 日の上限と、上限に達した端末の数 |
| `plus` | たっぷりプランの同じ数（端末ではなく定期購入ごと）。たっぷりプランが使われた日だけ |

```sh
# Git Bash ではパスの書き換えを止める
export MSYS_NO_PATHCONV=1
P="--profile sanpo-dev --region ap-northeast-1"
T=$(aws ssm get-parameter $P --name /yorisoi-ai-relay/dev/table-name --query Parameter.Value --output text)
aws dynamodb query $P --table-name "$T" --key-condition-expression "PK = :u" \n  --expression-attribute-values '{":u":{"S":"USAGE"}}' \n  --query "Items[].[SK.S, installs.N, calls.N, median.N, p90.N, max.N, atLimit.N]" --output text
```

CloudWatch では、名前空間 `YorisoiAiRelay` の `UsageInstalls`・`UsageCalls`・`UsageMedian`・`UsageP90`・`UsageMax`・`UsageAtLimit`（集計した時刻に 1 点）で見られる。集計し損ねた日（開発用では見たい日）は、7 日以内なら日付を渡して Lambda（`YorisoiAiRelay-<env>-DailyUsage…`）を動かし直す（`{"day":"2026-11-24"}`）。

1 回あたりの費用は、ログ（`YorisoiAiRelay-<env>-RelayLogs…`）の `generate` の行のトークン数と、上の表の単価から出す。CloudWatch Logs Insights で次のように集める。

```
filter event = "generate"
| stats count(*) as calls, sum(inputTokens) as inTok, sum(outputTokens) as outTok by kind, model
```

## 確かめる

```sh
U=https://teevxbmiaj.execute-api.ap-northeast-1.amazonaws.com/api
curl -s -X POST $U/v1/session/challenge
```

ログ（`YorisoiAiRelay-<env>-RelayLogs…`）には、呼び出しごとの種類・トークン数・時間と、エラーの種類だけが出る。Bedrock の失敗は、Bedrock のエラー文（使えるモデル・クォータ・混雑）も出る。
