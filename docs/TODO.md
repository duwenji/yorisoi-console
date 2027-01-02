# TODO

チャンネル管理システムで残っている作業。できている機能は [README](../README.md) と [利用ガイド](manual/README.md)、構成は [architecture.md](design/architecture.md) にある。

## 本番

本番の 4 つのスタック（中継・タイル・スタジオ・管理システム）と、ドメイン・メール・アカウントの守りは配備してある（構成は [ARCH-001](design/architecture.md) 図 8・A-2・A-17・A-24〜A-28、手順は [配備の手順](operations/deploy.md) と [鍵の手順書](operations/keys.md)）。SanpoGuide（1.25.0 から）と TabiGuide のリリース版は本番につながる。

2. 鍵の移し替えの本人確認の手順（ARCH-001 未決事項 No.5）
3. 準備役の台帳: 東京・福井と除外リストを公開した。ほかの都道府県は運営が順に決めて公開する（[運営ガイド 17 章](manual/operator.md#17-出どころの台帳と除外リスト)）
4. 次に中継を配備するとき、`api/src/relay/usage.ts` のコメントと `relay-stack.ts` の Lambda の説明にある「platform value-proposition H-9」を「yorisoi-business H-9」に直す（先に直すと、本番との差が出るため）
5. 配備を GitHub Actions に移すか、本番に出すものの選び方（ARCH-001 未決事項 No.7）
