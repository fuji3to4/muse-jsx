# タスクリスト: Athena パケット処理のリファクタリング

タグ自動判別ロジックの実装タスク。

- [x] `src/lib/athena-parser.ts` のリファクタリング
    - [x] ビットマスクによるデータタイプ抽出の実装
    - [x] ビットシフトによる周波数抽出の実装
    - [x] 動的なチャンネル数への対応 (EEG, OPTICAL)
- [x] `src/muse-athena.ts` の更新
    - [x] マジックナンバー (0x12, 0x47等) の排除
    - [x] タイプ名ベースのデータフロー構築
    - [x] 周波数情報を活用したタイムスタンプ処理
- [x] ドキュメント作成 (`implementation_plan.md`, `walkthrough.md`)
