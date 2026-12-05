# TODO

チャンネル管理システムで残っている作業。できている機能は [README](../README.md) と [利用ガイド](manual/README.md)、構成は [architecture.md](design/architecture.md) にある。

## 本番の準備

手順は [鍵の手順書](operations/keys.md) と [配備の手順](operations/deploy.md) にある。

1. 独自ドメインと、SES のサンドボックスの解除（[ARCH-001](design/architecture.md) 未決事項 No.1・No.6）。そのあと本番の `notify` を `ses` にする（DES-006 J-12・J-13）
2. 鍵の移し替えの本人確認の手順（ARCH-001 未決事項 No.5）
3. 運営の AI の中継（ARCH-001 A-21）: 本番は配備した（`https://relay.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 2）。アプリをつないで確かめるのは段 6
4. スポットのタイル（ARCH-001 A-22）: 本番は配備し、1 回目のタイルと季節の歌を上げた（`https://tiles.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 3）。準備役の台帳は段 5 で管理システムが置く。アプリをつないで確かめるのは段 6
5. スタジオ（ARCH-001 A-23）: 本番は配備した（`https://local.yorisoi-guide.com/`、platform ADR-PRODUCTION 段 4。利用規約が取れ、中継のウェブ ACL につながったことを確かめた）。一言を置いて確認の AI が通ることは、本番の中継のセッションが要るので段 6 でアプリから確かめる。`config.ts` の本番の `studio` を `true` にするのは段 5
