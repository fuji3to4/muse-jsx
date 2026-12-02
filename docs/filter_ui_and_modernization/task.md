# タスク: GATT切断エラーの修正と接続安定性の向上

## 概要
WebSocket/BluetoothのGATTサーバー切断（`NetworkError: GATT Server is disconnected`）が頻繁に発生する問題に対し、適切なエラーハンドリングと状態リセット機能を実装します。

## 完了条件
- [x] Notchフィルタの周波数設定機能
- [x] Bandpassフィルタの範囲設定機能
- [x] モダンなUIデザインへの刷新
- [ ] GATT切断時の自動検知とUI状態のリセット
- [ ] フィルタ切り替え時のストリーム生存チェックの追加
- [ ] 接続プロセス中の例外処理（try-catch）の強化
