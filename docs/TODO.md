# TODO

チャンネル管理システムで残っている作業。できている機能は [README](../README.md) と [利用ガイド](manual/README.md)、構成は [architecture.md](design/architecture.md) にある。

## 本番の準備

手順は [鍵の手順書](operations/keys.md) と [配備の手順](operations/deploy.md) にある。

1. 独自ドメインと SES のサンドボックスの解除は済み、本番の `notify` は `ses`（`noreply@yorisoi-guide.com`）にした（DES-006 J-12）。残りは、バウンス・苦情を SES の構成セットで受けて操作の記録に残すこと（J-13）
2. 鍵の移し替えの本人確認の手順（ARCH-001 未決事項 No.5）
3. 運営の AI の中継（ARCH-001 A-21）: 本番は配備した（`https://relay.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 2）。アプリをつないで確かめるのは段 6
4. スポットのタイル（ARCH-001 A-22）: 本番は配備し、1 回目のタイルと季節の歌を上げた（`https://tiles.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 3）。準備役の台帳は東京・福井と除外リストを公開した（候補は本番の Ledger タスクで全国を作った）。ほかの都道府県は運営が順に決めて公開する。アプリをつないで確かめるのは段 6
5. スタジオ（ARCH-001 A-23）: 本番は配備した（`https://local.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 4。利用規約が取れ、中継のウェブ ACL につながったことを確かめた）。一言を置いて確認の AI が通ることは、本番の中継のセッションが要るので段 6 でアプリから確かめる
6. 管理システム: 本番は配備した（`https://console.yorisoi-guide.com`・`https://channels.yorisoi-guide.com`、platform ADR-PRODUCTION 段 5）。ルート鍵はオフラインで作り、最初の鍵セット（署名鍵 `k-2026-12`、270 日）を登録して公開し、準拠テストが通った。アプリの内蔵のリスト（[鍵の手順書](operations/keys.md) 4 章の 7）は段 6 で
