# TODO

チャンネル管理システムで残っている作業。できている機能は [README](../README.md) と [利用ガイド](manual/README.md)、構成は [architecture.md](design/architecture.md) にある。

## 本番

本番の 4 つのスタック（中継・タイル・スタジオ・管理システム）と、ドメイン・メール・アカウントの守りは配備してある（構成は [ARCH-001](design/architecture.md) 図 8・A-2・A-17・A-24〜A-28、手順は [配備の手順](operations/deploy.md) と [鍵の手順書](operations/keys.md)）。両アプリのリリース版は 1.25.0 から本番につながる。

1. バウンス・苦情を SES の構成セットで受けて操作の記録に残す（DES-006 J-13）
2. 鍵の移し替えの本人確認の手順（ARCH-001 未決事項 No.5）
3. 準備役の台帳: 東京・福井と除外リストを公開した。ほかの都道府県は運営が順に決めて公開する（[運営ガイド 17 章](manual/operator.md#17-出どころの台帳と除外リスト)）
4. 配備を GitHub Actions に移すか、本番に出すものの選び方（ARCH-001 未決事項 No.7）
