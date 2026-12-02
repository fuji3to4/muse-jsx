# Plan: OpenMuse準拠のathena-parserリファクタリング

## TL;DR

OpenMuse `decode.py` の構造に合わせて `athena-parser.ts` のタグ処理を整理する。
主な変更点：SENSOR_CONFIG テーブルの追加、0x11 EEG サンプル数バグ修正、
チャンネル名定数のエクスポート、スケーリング統一。

---

## 発見した差分 (OpenMuse vs 現行実装)

| 項目 | OpenMuse | 現行 athena-parser.ts |
|------|----------|----------------------|
| SENSORS テーブル | 集中定義 (tag→型/ch/サンプル/rate/data_len) | switch-case 分散 |
| 0x11 EEG | **4ch × 4 samples** = 28B | **4ch × 2 samples** (バグ!) |
| 0x12 EEG | 8ch × 2 samples = 28B | 8ch × 2 samples ✓ |
| EEG スケール | `raw × (1450/16383)` (センタリング無し) | `(raw-8192) × (1450/16383)` |
| ACC_SCALE | 0.0000610352 | 0.0000610352 ✓ |
| GYRO_SCALE | -0.0074768 | -0.0074768 ✓ |
| OPTICS_SCALE | 1/32768 | 1/32768 ✓ |
| チャンネル名 | EEG_TP9, ACC_X, OPTICS_LI_NIR 等 | エクスポートなし |
| OPTICS4 channels | LI_NIR, RI_NIR, LI_IR, RI_IR (index 4-7) | generic |
| 0x53 DRL/REF | Unknown (data_len=24) | DRL_REF デコード |
| Battery data_len | 188 bytes min (0x88) | data.length (全消費) |

---

## Steps

### Phase 1: athena-parser.ts の変更

1. `SENSOR_CONFIG` テーブル追加 - OpenMuse SENSORS と同等のマッピングを定数として追加
   - 各tagに type, n_channels, n_samples, rate, data_len を定義
   
2. **[バグ修正]** 0x11 EEG の `samples` 戻り値を 2→4 に修正
   - これにより `muse-athena.ts` の `channels = allSamples.length / samples` が 16/4=4 に正しく計算される
   - 現在は 16/2=8 チャンネルと誤って出力されている

3. チャンネル名定数のエクスポート
   - `channelNames`: ['TP9', 'AF7', 'AF8', 'TP10', 'AUX_1', 'AUX_2', 'AUX_3', 'AUX_4']
   - `ACCGYRO_CHANNELS`: ["ACC_X", "ACC_Y", "ACC_Z", "GYRO_X", "GYRO_Y", "GYRO_Z"]
   - `OPTICS_CHANNELS`: 16要素 (LO_NIR, RO_NIR, LO_IR, RO_IR, LI_NIR, RI_NIR, LI_IR, RI_IR, ...)
   - `selectOpticsChannels(n: number)` ヘルパー (4/8/16ch 対応)

4. EEGスケーリング - 要確認（後述 Decisions 参照）

5. Battery 0x88 の data_len
   - OpenMuse は 188 bytes 固定読み (最小値)
   - 現行は `data.length` (可変) → バッテリーは先頭2バイトしか読まないので実害なし、維持でも可

### Phase 2: muse-athena.ts の対応 (Phase 1依存)

6. `channelNames` を `athena-parser.ts` から参照するよう更新
7. `opticalChannelNames` を `selectOpticsChannels` に置き換え
8. optical の `opticalChannel: i % 3` → 正しい channel index に修正

---

## 対象ファイル

- `src/lib/athena-parser.ts` — SENSOR_CONFIG, 0x11修正, 定数エクスポート
- `src/muse-athena.ts` — channelNames参照更新, optical channel修正
- `src/lib/muse-interfaces.ts` — 必要に応じて AthenaOpticalReading.opticalChannel のコメント更新

---

## Verification

1. `npm test` または vitest で `athena-parser.spec.ts` が全パス
2. 0x11 パケットをパースして channels=4, samples=4 が返ることを確認
3. EEG scaling の数値が OpenMuse と一致することを確認
4. demo サイトで EEG ストリームの ch 数が正しく表示 (4ch)

---

## Decisions (確定)

1. **EEG センタリング**: `(raw - 8192) × scale` vs `raw × scale`
   - OpenMuse: センタリングなし
   - MY_NOTE.md: `µV = (raw₁₄ − 8192) × 0.0885` (センタリングあり)
   - センタリング有りの方が EEG として自然 (0µV 付近に分布)
   
2. **0x53 DRL/REF**: デコード維持 vs Unknown に変更
   - OpenMuse は Unknown 扱い (data_len=24 のみ定義)
   - 現行はデコード済み → 有用データのため維持で良いか？
