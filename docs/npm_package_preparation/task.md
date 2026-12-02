# タスク: npmパッケージ化に向けたプロジェクト整備

npmレジストリへの登録およびGitHubからの直接インストールを円滑にするため、プロジェクト構成を最適化し、ライブラリ本体の依存関係とデモ用の依存関係を分離します。

## 完了定義
- [ ] `src/index.ts` を作成し、ライブラリの全公開APIをエクスポートする。
- [ ] `package.json` の `main` および `typings` を `src/index.ts` 由来のものに更新する。
- [ ] `package.json` の `dependencies` からデモ専用のパッケージを `devDependencies` に移動する。
- [ ] `demo/src/App.tsx` のインポート文を、新しい `src/index.ts` を経由するように最適化する。
