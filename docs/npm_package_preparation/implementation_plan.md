# 実装計画: npmパッケージ化に向けたプロジェクト整備

## 現状の分析
- ライブラリのエントリーポイントが分散している。
- `package.json` の `dependencies` に、ライブラリ本体には不要なデモ用パッケージ（React, Recharts等）が含まれている。
- `demo/src/App.tsx` が個別のソースファイルを直接参照している。

## 修正方針
1. **エントリーポイントの統合**: `src/index.ts` を作成し、外部から利用すべきクラスや型をすべてここでエクスポートします。
2. **依存関係の整理**: ライブラリを利用する際に不要なパッケージを `devDependencies` に移動し、パッケージを軽量化します。
3. **メタデータの更新**: `package.json` の設定を、統合されたエントリーポイントを指すように修正します。
4. **デモコードの最適化**: 統合されたエントリーポイントを使用するようにデモ側のインポートを修正します。

## 実装ステップ

### 1. `src/index.ts` の作成
- `MuseClient`, `MuseAthenaClient`, 各種インターフェース、ユーティリティ関数をエクスポート。

### 2. `package.json` の修正
- `main`: `dist/index.js`
- `typings`: `dist/index.d.ts`
- `dependencies` の整理:
    - 保持: `rxjs`, `rxjs` 関連
    - `devDependencies` へ移動: `react`, `react-dom`, `recharts`, `@neurosity/pipes`, `@types/web-bluetooth`
- `files` フィールドに `dist` が含まれていることを確認（既存）。

### 3. `demo/src/App.tsx` の修正
- `../../src/muse` や `../../src/muse-athena` からの個別インポートを、`../../src` からの一括インポートに変更。

## リスクと対策
- **ビルドエラー**: `src/index.ts` を追加したことで `tsc` の挙動が変わらないか確認します。
- **実行時エラー**: デモが正常に動作し続け、インポートパスの変更で不具合が起きないか確認します。
