# 配備の手順

ARCH-001 の構成を AWS に配備し、承認済みチャンネル・リストを出せる状態にする手順。署名鍵と鍵セットの登録は、運営の画面か `tools/provision` で行う。

スタジオを使う環境（`infra/lib/config.ts` の `studio` が `true`。開発用）では、管理システムより先に中継とスタジオを配備しておく（[運営の AI の手順](ai-relay.md)・[スタジオの手順](studio.md)）。管理システムはスタジオの表・バケットの名前を Parameter Store から読む。

## 開発用（dev）

| 項目 | 値 |
|---|---|
| AWS アカウント | 140023390410（SSO プロファイル `sanpo-dev`） |
| リージョン | ap-northeast-1 |
| スタック | `YorisoiConsole-dev` |
| リストID | `sc1363urrzsrhjuxasgz5pnxkcf5mcieqhv` |
| ルート鍵の公開鍵 | `YMe_dQimd3AaMZs5izjDlXjnAKdq7Vi9nfagFVjECEI` |
| 公開 URL | https://d32t2reyxml47d.cloudfront.net |
| 運営の画面 | https://d32w19p7au8cu2.cloudfront.net |
| ログイン | https://yorisoi-console-dev.auth.ap-northeast-1.amazoncognito.com（ユーザープール `ap-northeast-1_dy8A7T1fG`） |
| 運営 | tofumiyoshi@gmail.com（`operator` グループ） |
| 窓口（案内文書の `contact`） | duwenji@gmail.com（通報と権利の申し立て。本番も同じ） |

開発用のルート鍵の秘密鍵と合言葉は、リポジトリの外（配備した端末のユーザーのホームの `.yorisoi-console/dev/`、アクセス権は本人のみ）にある。開発用のリストはアプリに内蔵しない（ARCH-001 A-2）。本番のルート鍵は[鍵の手順書](keys.md)に従い、オフラインの端末で作る。

### 手順

```sh
aws sso login --profile sanpo-dev
export AWS_PROFILE=sanpo-dev

# 1. 配備（CDK の bootstrap は済んでいる。版 25）。SPA を先にビルドする
npm run build -w web
cd infra
npx cdk diff   -c env=dev -c rootPublicKey=YMe_dQimd3AaMZs5izjDlXjnAKdq7Vi9nfagFVjECEI
npx cdk deploy -c env=dev -c rootPublicKey=YMe_dQimd3AaMZs5izjDlXjnAKdq7Vi9nfagFVjECEI
cd ..

# 2. 署名鍵と鍵セットを登録し、1 回公開する（済んでいる手順は飛ばす）
npm run provision -w tools/provision -- --env dev --root-key ~/.yorisoi-console/dev

# 3. 準拠テスト
npm run check -w conformance -- https://d32t2reyxml47d.cloudfront.net --provider sc1363urrzsrhjuxasgz5pnxkcf5mcieqhv
```

- `tools/provision` は、スタックの出力から KMS の署名鍵を読み、KMS から公開鍵を取り出して `SIGNKEY` に登録する。鍵セットに載っていない鍵があれば、ルート鍵で新しい鍵セット（`seq` + 1、署名鍵の有効期間 180 日）に署名して `KEYSET` に登録する。最後に公開の Lambda を 1 回呼ぶ
- 以後は、毎日 03:00（日本時間）に EventBridge Scheduler が作り直す
- 運営の画面ができたので、署名鍵と鍵セットの登録は画面（「署名鍵・鍵セット」）でもできる。`tools/provision` は最初の 1 回や、画面が使えないときに使う

### 運営の担当者を足す

運営の担当者は登録の画面からはなれない。管理者が作り、`operator` グループに入れる（ARCH-001 A-4）。

```sh
aws cognito-idp admin-create-user --user-pool-id ap-northeast-1_dy8A7T1fG --username <メール>   --user-attributes Name=email,Value=<メール> Name=email_verified,Value=true --desired-delivery-mediums EMAIL
aws cognito-idp admin-add-user-to-group --user-pool-id ap-northeast-1_dy8A7T1fG --username <メール> --group-name operator
```

仮のパスワードがメールで届く。最初のログインでパスワードを変え、認証アプリで MFA（TOTP）を登録する。

### 手元で SPA を動かす

```sh
CONSOLE_URL=https://d32w19p7au8cu2.cloudfront.net npm run dev -w web   # http://localhost:5173
```

開発用のユーザープールは `http://localhost:5173/callback` を許しているので、そのままログインできる（本番は許さない）。

## アカウントの守り（開発用と本番で共通）

アカウントに 1 つずつの守り（[platform ADR-PRODUCTION](https://github.com/duwenji/yorisoi-platform/blob/main/docs/decisions/ADR-PRODUCTION.md) P-2・P-9・P-15）。開発用も本番も同じアカウント（140023390410）に置くので、両方を見る。人の操作は SSO だけで、アカウントに IAM ユーザーは置かない。

| 守り | どこで | 入れ方 |
|---|---|---|
| CloudTrail の証跡 `yorisoi-account`（全リージョン、変更だけ、1 年） | 東京 | `YorisoiAccountGuard` |
| AWS Budgets `yorisoi-prod`（タグ `environment=prod`、月 60 USD）・`yorisoi-account`（アカウント全体、月 80 USD） | — | `YorisoiAccountGuard`（東京） |
| GuardDuty（基本の検出と S3 の保護）と、重要度「中」以上の知らせ | 東京 | CLI と `YorisoiAccountGuard` |
| IAM Access Analyzer `yorisoi-account`（外からのアクセス）と、検出の知らせ | 東京 | CLI と `YorisoiAccountGuard` |
| S3 の公開をアカウント全体で防ぐ（Block Public Access） | アカウント | CLI |
| ルートユーザーの利用と、CDK 以外での IAM の変更の知らせ | us-east-1 | `YorisoiAccountGuard` |
| コストの異常の検出（既定の見張り）の通知先 | — | 請求の画面 |

知らせはすべて同じアドレス（`alerts@yorisoi-guide.com`）に送る。独自ドメインのメールができるまでは、開発用の警報と同じ Gmail に送る。

```sh
cd infra
# 1. CLI で有効にする（一度だけ。済んでいる）
aws s3control put-public-access-block --account-id 140023390410 --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws accessanalyzer create-analyzer --analyzer-name yorisoi-account --type ACCOUNT --region ap-northeast-1
aws guardduty create-detector --enable --finding-publishing-frequency FIFTEEN_MINUTES --region ap-northeast-1   --features Name=S3_DATA_EVENTS,Status=ENABLED Name=EKS_AUDIT_LOGS,Status=DISABLED Name=EBS_MALWARE_PROTECTION,Status=DISABLED              Name=RDS_LOGIN_EVENTS,Status=DISABLED Name=LAMBDA_NETWORK_LOGS,Status=DISABLED Name=RUNTIME_MONITORING,Status=DISABLED
# SSO のロールは SSO の仕組み（SAML）から引き受けられるのが正しいので、その検出は閉じる
aws accessanalyzer create-archive-rule --analyzer-name yorisoi-account --rule-name sso-saml-provider --region ap-northeast-1   --filter '{"principal.Federated":{"contains":["saml-provider/AWSSSO_"]},"resourceType":{"eq":["AWS::IAM::Role"]}}'

# 2. 東京と us-east-1 に配備する（us-east-1 も CDK の bootstrap は済んでいる）。削除の保護が付いている
npx cdk -a "npx tsx bin/account-guard.ts" deploy --all -c alertEmail=<知らせのアドレス>
```

配備のあと、2 つのリージョンから届く SNS の確認メールのリンクを開く。確かめる:

- Access Analyzer の未対応の検出が 0 件（`aws accessanalyzer list-findings-v2 … --filter '{"status":{"eq":["ACTIVE"]}}'`）。出たら直すか、意図したものなら規則を足して閉じる
- GuardDuty の見本の検出（`aws guardduty create-sample-findings --detector-id <id> --finding-types UnauthorizedAccess:IAMUser/InstanceCredentialExfiltration.OutsideAWS`。重要度「高」。知らせるのは「中」以上なので、低い見本は届かない）の知らせが届く
- ルートユーザーでコンソールに入ると知らせが届く。SSO で IAM を変えると知らせが届く

## ドメインのメール（本番だけ）

`yorisoi-guide.com` のメール（[platform ADR-PRODUCTION](https://github.com/duwenji/yorisoi-platform/blob/main/docs/decisions/ADR-PRODUCTION.md) P-4・P-14）。スタック `YorisoiMail-prod`（`infra/lib/mail-stack.ts`、東京）が、次をまとめて持つ。

- 送信: SES のドメインの ID（DKIM）、MAIL FROM の `mail.yorisoi-guide.com`、SPF、DMARC（`p=none`、報告は受けない）
- 受信: MX は東京の SES の受信。受けるのは `contact@`・`alerts@` だけで、ほかの宛先は断る。迷惑メール・ウイルスの判定に落ちたものは捨てる。通ったものは S3 に 30 日置き、Lambda で転送先の Gmail に送り直す（差出人は受けたアドレス、`Reply-To` は元の差出人）
- 転送先は `mailConfig.forwards`。`contact@` は通報・権利の申し立ての Gmail、`alerts@` は警報の Gmail。転送先の Gmail も SES の ID にしてあるので、サンドボックスのあいだも転送できる

```sh
cd infra
npx cdk -a "npx tsx bin/mail.ts" deploy
```

配備のあと、転送先の 2 つの Gmail に届く「Amazon Web Services – Email Address Verification Request」のリンクを開く。

`contact@` の名前での返信は、Gmail の「別のアドレスから送信」で SES の SMTP を使う。SMTP のための IAM ユーザー `yorisoi-smtp-contact`（アカウントでただ 1 つの IAM ユーザー。`contact@` からの `ses:SendRawEmail` だけ）は同じスタックが作る。鍵は CLI で作り、SMTP のパスワードに変えて手元の `~/.yorisoi-console/prod/smtp-contact.txt` に置く（AWS のアクセスキーの秘密は残さない）。

```sh
aws iam create-access-key --user-name yorisoi-smtp-contact   # 出力をそのまま SMTP のパスワードに変える（SES の「SMTP 認証情報の取得」の手順のとおり、領域は ap-northeast-1）
```

Gmail（`contact@` の転送先）の 設定 → アカウントとインポート → 他のメールアドレスを追加 で、名前とアドレス `contact@yorisoi-guide.com`（エイリアスとして扱うのチェックは外す）、SMTP サーバー `email-smtp.ap-northeast-1.amazonaws.com`・ポート 587・TLS・ユーザー名とパスワードはファイルのものを入れる。確認のコードは `contact@` に届き、転送で同じ Gmail に来る。鍵を入れ替えるときは新しい鍵を作って Gmail を直し、古い鍵を消す。確かめる: 外のアドレスから `contact@`・`alerts@` に送ると Gmail に届き、返信が元の差出人に向くこと。

## 本番用（prod）

| 項目 | 値 |
|---|---|
| AWS アカウント | 140023390410（開発用と同じ。SSO プロファイル `sanpo-dev`） |
| リージョン | ap-northeast-1 |
| スタック | `YorisoiConsole-prod` |
| リストの名前 | Yorisoi 公式チャンネル |
| リストID | `sc1zwmny5rm2d7avnqxvbktken5kbtlquxr` |
| ルート鍵の公開鍵 | `r1ZnI6eYWnfshJVHCjMaqKC5b36tDlEz88IK-BG0lnk` |
| 署名鍵 | `k-2026-12`（KMS） |
| 公開 URL | https://channels.yorisoi-guide.com |
| 運営の画面 | https://console.yorisoi-guide.com |
| ログイン | https://yorisoi-console-prod.auth.ap-northeast-1.amazoncognito.com（ユーザープール `ap-northeast-1_qnhBr4rzy`） |
| 運営 | tofumiyoshi@gmail.com（`operator` グループ） |
| 窓口（案内文書の `contact`） | contact@yorisoi-guide.com |
| 通知の送信元 | noreply@yorisoi-guide.com（SES） |

本番のルート鍵の秘密鍵は、オフラインの USB メモリ 2 本にだけある（[鍵の手順書](keys.md) 1 章）。

運営の AI の中継・スポットのタイル・スタジオ・管理システムを配備した。作る順番は [platform ADR-PRODUCTION](https://github.com/duwenji/yorisoi-platform/blob/main/docs/decisions/ADR-PRODUCTION.md) のとおり。本番も開発用と同じアカウントに `-prod` のスタックを並べ、4 つのスタックには削除の保護が付く。最初の鍵セットは `tools/provision` を使わず、[鍵の手順書](keys.md) 4 章のとおり画面とオフラインの端末で登録する。

### 本番の名前と証明書

本番は、どのスタックも `yorisoi-guide.com` の名前で答える（ADR-PRODUCTION P-3）。アプリに組み込む URL がスタックの作り直しで変わらないようにするため。開発用は AWS の名前のまま。名前は各スタックの設定（`domainName` など）にあり、CloudFront の代替ドメイン名と API Gateway のカスタムドメイン、Route 53 のレコードは本番の配備で一緒にできる（`infra/lib/domain.ts`）。

| 名前 | 向け先 | 設定 |
|---|---|---|
| `relay.yorisoi-guide.com` | 中継の REST API（ステージ `api` をドメインの直下に） | `relay-config.ts` の `domainName` |
| `tiles.yorisoi-guide.com` | タイルの CloudFront | `tiles-config.ts` の `domainName` |
| `local.yorisoi-guide.com` | スタジオの REST API（同上） | `local-materials-config.ts` の `domainName` |
| `audio.yorisoi-guide.com` | スタジオの音声の CloudFront | 同 `audioDomainName` |
| `channels.yorisoi-guide.com` | 管理システムの公開用の CloudFront（承認済みチャンネル・リスト） | `config.ts` の `publicDomainName` |
| `console.yorisoi-guide.com` | 管理システムの画面の CloudFront（Cognito の戻り先もこの名前） | 同 `consoleDomainName` |

REST API はステージを直下に置くので、本番の URL は `https://relay.yorisoi-guide.com/v1/…` になる（開発用の `…/api/v1/…` の `api/` がない）。TLS は CloudFront が 1.2（2021）以上、API Gateway が 1.2 以上。

証明書は `*.yorisoi-guide.com` の 2 枚で、スタック `YorisoiCerts-prod` が us-east-1（CloudFront 用）と東京（API Gateway 用）に 1 枚ずつ作り、DNS で検証して自動で更新する。ARN は `infra/lib/domain.ts` の `PROD_DOMAIN` に書いてある（更新しても ARN は変わらない）。

```sh
cd infra
npx cdk -a "npx tsx bin/certs.ts" deploy --all   # 済んでいる。作り直したら ARN を PROD_DOMAIN に写す
```
