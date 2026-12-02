# muse-jsx 受け渡し：Athena のタイムスタンプが前後する問題

- 対象：`muse-jsx@0.3.1`（`MuseAthenaClient`、`zipSamples`）
- 発見元：word-haku（Muse S Athena の光センサー 4ch をリアルタイム表示・記録する機能、ブランチ `feat/athena-optics`）
- 作成日：2026-12-02

## 1. 何が起きているか

Athena の光センサー（64 Hz）をリアルタイム表示すると、不定期にグラフが空に戻る。
原因は、**サンプルの時刻が前のサンプルより過去に戻ることがある**ため（グラフは時刻が戻ると「接続し直した」とみなして履歴を捨てていた）。
同じ時刻が記録データにも保存されるので、保存済みの `timestamps` も前後が入れ替わる箇所がありうる。

## 2. 原因（コード上の事実）

### 2.1 パケットの基準時刻（`MuseAthenaClient.getPacketBaseTimestamp`）

`dist-esm/muse-athena.js` 157 行付近：

```js
getPacketBaseTimestamp(lastTimestamp, currentTimestamp, nSamples, rateHz) {
    if (lastTimestamp !== null && currentTimestamp - lastTimestamp > 1000) lastTimestamp = null;
    if (lastTimestamp === null) return currentTimestamp - ((nSamples - 1) * 1000) / rateHz;
    if (currentTimestamp <= lastTimestamp) return currentTimestamp;          // (A)
    const predicted = lastTimestamp + (nSamples * 1000) / rateHz;
    if (predicted <= currentTimestamp) return predicted;
    const step = (currentTimestamp - lastTimestamp) / nSamples;               // (B)
    return lastTimestamp + step;
}
```

- `lastTimestamp` には**前のパケットの基準時刻（先頭サンプルの時刻）**が入る（`this.lastOpticalTimestamp = packetTimestamp` など）。
- 1パケットの各サンプルは、利用側で `基準 + k * 1000 / rateHz`（k = 0..nSamples-1）として扱われる（EEG は `zipSamples`、光センサーは利用側で同様に補う前提）。
- **(B)**：パケットが詰まって早く届くと、次の基準時刻を `last + (経過 / nSamples)` に詰める。この値は前のパケットの最後のサンプル `last + (nSamples-1) * 1000/rateHz` より小さくなりうる。
- **(A)**：到着時刻が前の基準以下なら、到着時刻をそのまま返す。これも前のパケットの途中より前になる。

### 2.2 数値例（光センサー 0x34：4ch × 3 サンプル、64 Hz、間隔 15.625 ms）

| | 到着 | 基準時刻 | 各サンプルの時刻 |
|---|---|---|---|
| パケット0 | 1000 + 31.25 | 1000 | 1000, 1015.625, **1031.25** |
| パケット1 | 1030（詰まって早く届く） | (B) → 1000 + 30/3 = **1010** | **1010**, 1025.625, 1041.25 |

→ 1031.25 の次が 1010 になり、時刻が戻る。

### 2.3 EEG も同じ構造（未検証）

EEG も同じ `getPacketBaseTimestamp` で基準を作り、`lib/zip-samples.js` が `readings[0].timestamp + index * 1000 / EEG_FREQUENCY` を付ける。
したがって EEG（256 Hz）でも、パケットが詰まって届くと時刻が前後する可能性がある（コードを読んだ限り。実データでは未確認）。
ACC/GYRO も同じ関数を使っている。

## 3. 直し方の案（手軽な順）

### 案1：基準時刻を戻さない（最小の修正）

- 次の基準時刻は、必ず `前の基準 + nSamples * 1000 / rateHz` 以上にする（= 前のパケットの最後のサンプルの次以降）。
- (A)・(B) の「到着時刻に寄せる」処理は、時刻を戻す方向には使わない。実時間とのずれは、いきなり合わせず少しずつ補正する（例：毎パケット、ずれの数%だけ寄せる。または到着時刻とサンプル数の関係を直線で当てはめる）。
- 1 秒以上空いたら到着時刻に合わせ直す現行の処理は残してよい（その場合も前の時刻より後になる）。

### 案2：パケット番号で取りこぼしを見分ける

- `parseAthenaNotification` はヘッダーの `packetIndex`（バイト 1–2、16 bit）を読んでいるが、時刻の計算には使っていない。
- stream ごとに直前の番号を覚え、番号が飛んだら**飛んだサンプル数だけ時計を進める**。「1 秒以上空いたら合わせ直す」だけだと、取りこぼし（データが欠けた）と単なる到着の遅れを区別できない。
- 注意：`packetIndex` は物理パケット単位で全センサー共通。stream ごとの欠けを数えるには、その stream のブロックが毎パケット来るのか（来ない場合は何パケットおきか）を実データで確かめる必要がある。16 bit の折り返しも考慮する。

### 案3：機器側の時刻を使う（効果は最大、要検証）

- ヘッダー 14 バイトのうち **バイト 3–8 は未使用**。ここに機器側のクロック（またはサンプルカウンタ）が入っていれば、到着時刻に頼らずに正確な時刻を付けられ、**EEG と光センサーを同じ時計で並べられる**（EEG＋fNIRS の同時解析に最も効く）。
- 実際にクロックが入っているかは未確認。確かめ方：
  1. 実機で `rawPackets` を数十秒記録する
  2. バイト 3–8 を 16/32 bit・リトルエンディアンなどで読み、パケットごとに単調に増えるか見る
  3. 増え方が、そのパケットのサンプル数（または経過時間）と比例するか見る
  4. OpenMuse など、他の Athena 実装でのヘッダーの解釈と比べる

## 4. テストしてほしいこと

- 案1：2.2 の数値例で、全サンプルの時刻が単調増加になる（パケット1 の先頭が 1046.875 以上になる）
- 案1：到着が `currentTimestamp <= lastTimestamp` になるケースでも時刻が戻らない
- 案1：1 秒以上の空白のあとは到着時刻付近に合わせ直し、それでも前のサンプルより後になる
- 案1：長時間（例：64 Hz で 1 時間分）到着時刻に揺らぎを入れて流しても、実時間とのずれが一定の範囲に収まる（補正が効いている）
- EEG（`zipSamples` 経由）・ACC/GYRO・光センサーの 3 系統で同じ性質が成り立つ
- 案2：`packetIndex` が飛んだとき、その分だけ時刻が進む。16 bit の折り返し（65535 → 0）を飛びと誤認しない

## 5. word-haku 側の現状（参考）

- 光センサーについては、アプリ側で暫定対処済み：`src/lib/optics/opticsTimestamps.ts` の `createOpticsTimestamper` が、次のサンプルを必ず「前のサンプル + 1000/64 ms」以上にする（commit `9bfb319`）。
- muse-jsx 側が直っても、この補正は害がないので残せる（不要になれば外す）。
- EEG にはアプリ側の補正を入れていない。muse-jsx 側の修正で直るのが望ましい。
- 保存済みデータ（MongoDB `eegs_v2`、`stream: "eeg" | "optics"`）の `timestamps` に逆戻りがあるかを確かめるスクリプトは、必要なら word-haku 側で用意する。
