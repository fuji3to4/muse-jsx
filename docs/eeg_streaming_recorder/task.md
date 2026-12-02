# タスク: EEGデータストリーミング記録・エクスポート機能の実装

## 概要
Muse/AthenaデバイスからのEEGデータストリーミングをリアルタイムで記録し、後でCSVとしてエクスポートできる機能を実装する。メモリ溢れを防ぐため、データはIndexedDBに保存する。

## ステップ
- [x] `idb` ライブラリのインストール
- [x] IndexedDB 操作用のユーティリティ `demo/src/db.ts` の作成（EEG & パケット対応）
- [x] EEG記録用コンポーネント `demo/src/EEGRecorder.tsx` の作成
- [x] `useMuse` フックの修正（フィルタ適用済みストリームの公開）
- [x] `App.tsx` への統合（グラフ上への記録ボタン配置、SPA化）
- [x] `AthenaLogger.tsx` の IndexedDB 移行
- [x] パケットとデータの同時記録への対応と安全性確保
