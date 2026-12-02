# Athena 単調増加タイムスタンプ Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Athena の EEG・ACC/GYRO・光センサーのサンプル時刻が決して過去に戻らず、公称レートの一定間隔で進むようにする。

**Architecture:** `MuseAthenaClient.getPacketBaseTimestamp` から「到着時刻に寄せて戻す」分岐 (A)(B) を削除し、通常時は常に `last + nSamples * 1000/rateHz` を返す。1秒以上遅れたときだけ到着時刻に合わせ直す（その場合も前より後）。到着時刻・マーカー等の時計を `Date.now()` から `performance.timeOrigin + performance.now()` を返す private メソッドに差し替える。

**Tech Stack:** TypeScript, RxJS, Jest (ts-jest, jsdom), web-bluetooth-mock

**Spec:** `docs/superpowers/specs/2026-12-02-athena-timestamp-monotonic-design.md`（元の報告：`docs/2026-12-02-muse-jsx-athena-timestamps.md`）

## Global Constraints

- 変更対象は `src/muse-athena.ts` と `src/muse-athena.spec.ts`（＋ドキュメント）。`src/muse.ts`（classic Muse）は変更しない。
- 時刻の値はエポックミリ秒（小数可）のまま。保存データの形式を変えない。
- 1秒（`> 1000` ms）の合わせ直し閾値は現行値を維持する。
- `packetIndex` による補正・ヘッダーバイト 3–8 の利用は行わない。
- テストは `npx jest src/muse-athena.spec.ts`、全体確認は `npm test`（lint + jest）。

## Review Focus

1. 1回の BLE 通知に同じ種類のパケットが複数入り、全て同じ到着時刻になる → 全サンプルが単調増加（Task 2 の統合テストで固定）。
2. 時計が実時間より先行した状態（到着が予測より早い状態が続く）→ 時刻は戻らず公称間隔のまま進む（Task 1 の単体テスト・長時間テストで固定）。
3. pause/resume・stop/start の直後 → `last` がリセットされ、新しい到着時刻から始まる（既存の reset lifecycle テストで固定済み、変更しないこと）。
4. 1秒超の空白後の合わせ直し → 到着時刻付近に戻り、かつ前のパケット最終サンプルより後（Task 1）。
5. `injectMarker` を引数なしで呼んだとき → データと同じ時計の値が入る（Task 2）。

---

### Task 1: `getPacketBaseTimestamp` を単調増加にする

**Files:**
- Modify: `src/muse-athena.ts:216-239`
- Test: `src/muse-athena.spec.ts:171-204`（`describe('getPacketBaseTimestamp')`）

**Interfaces:**
- Produces: `private getPacketBaseTimestamp(lastTimestamp: number | null, currentTimestamp: number, nSamples: number, rateHz: number): number`（シグネチャ不変、意味変更：戻り値は常に `lastTimestamp + nSamples*1000/rateHz` 以上）

- [ ] **Step 1: 既存テストを新仕様に書き換え・追加する**

`describe('getPacketBaseTimestamp')` 内。`client = new MuseAthenaClient() as any`、`fn = client.getPacketBaseTimestamp.bind(client)`。

- 削除：`'returns current time when the clock has not advanced (stale/duplicate)'` と `'spreads evenly across the actual elapsed interval when arrival is faster than nominal'`
- 残す：`last === null` の後ろ倒し、通常時の `1000 + 4*1000/256`
- 書き換え：`'force-resyncs ... exceeds 1 second'` → 期待値は `2500 - 3*1000/256` のまま（`next = 1015.625` より大きいので max で変わらない）
- 追加：

```ts
it('never goes backward when arrival equals or precedes the last base', () => {
    expect(fn(1000, 1000, 4, 256)).toBeCloseTo(1000 + (4 * 1000) / 256, 6);
    expect(fn(1000, 990, 4, 256)).toBeCloseTo(1000 + (4 * 1000) / 256, 6);
});

it('keeps nominal spacing when a packet arrives early (report example 2.2, optics 64Hz x3)', () => {
    // packet0 base 1000 -> last sample 1031.25; packet1 arrives at 1030
    const base1 = fn(1000, 1030, 3, 64);
    expect(base1).toBeCloseTo(1046.875, 6);
});

it('resync after a >1s gap is still later than the previous packet', () => {
    // arrival 1001.5ms after last base, 3 samples @64Hz
    const base = fn(1000, 2001.5, 3, 64);
    expect(base).toBeCloseTo(2001.5 - (2 * 1000) / 64, 6);
    expect(base).toBeGreaterThanOrEqual(1000 + (3 * 1000) / 64);
});

it('stays monotonic and bounded over 1 hour of jittered 64Hz arrivals', () => {
    // 決定的な PRNG（mulberry32 等、seed 固定）で到着遅延 0〜50ms を生成。
    // 機器レート誤差 rateErr を -100ppm, 0, +100ppm の3通りで回す。
    // 真のパケット先頭時刻 t_k = t0 + k*3*1000/(64*(1+rateErr))、到着 = t_k + 2*1000/64 + jitter
    // 64Hz * 3600s / 3 = 76800 パケット
    // assert: base_k >= base_{k-1} + 3*1000/64 - 1e-9（全 k）
    // assert: |base_k - t_k| < 1000（全 k）
});
```

- [ ] **Step 2: テストが落ちることを確認**

Run: `npx jest src/muse-athena.spec.ts -t getPacketBaseTimestamp`
Expected: `never goes backward` と `keeps nominal spacing` が FAIL（現行は 1000 / 1010 を返す）

- [ ] **Step 3: 実装**

`period = 1000 / rateHz`、`next = last + nSamples * period`、`backdated = current - (nSamples - 1) * period`。
- `last === null` → `backdated`
- `current - last > 1000` → `Math.max(backdated, next)`
- それ以外 → `next`

既存コメントは新しい挙動に合わせて書き直す（「BrainFlow の到着時刻モデル」ではなく「公称レートで進め、時刻を戻さない。1秒超の遅れのみ合わせ直す」）。

- [ ] **Step 4: テストが通ることを確認**

Run: `npx jest src/muse-athena.spec.ts -t getPacketBaseTimestamp`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/muse-athena.ts src/muse-athena.spec.ts
git commit -m "fix: never move Athena packet timestamps backward"
```

---

### Task 2: 時計を `performance` に差し替え、3系統の統合テストを追加

**Files:**
- Modify: `src/muse-athena.ts`（173 行付近 rawPackets、249 行付近 到着時刻、338 行付近 バッテリー、409 行付近 `injectMarker` 既定値）
- Test: `src/muse-athena.spec.ts`（`describe('EEG packet timestamps')` 368 行〜、および新規 describe）
- Modify: `docs/ATHENA_TIMESTAMP_FIX.md`

**Interfaces:**
- Consumes: Task 1 の `getPacketBaseTimestamp`
- Produces: `private nowMs(): number` — `performance.timeOrigin + performance.now()` を返す。テストは `jest.spyOn(MuseAthenaClient.prototype as any, 'nowMs')` で差し替える。

- [ ] **Step 1: 既存の統合テストの時計モックを差し替え、新テストを追加する**

- `'EEG packet timestamps'` 内の `jest.spyOn(Date, 'now')` を `jest.spyOn(MuseAthenaClient.prototype as any, 'nowMs')` に置き換える（期待値は不変）。
- 追加（同じファイル、既存の `buildPacket` / `packUnsignedValues` パターンを流用）：

```ts
describe('monotonic timestamps across streams', () => {
    it('EEG: two 0x12 packets in one notification (same arrival) yield strictly increasing zipped sample times', ...)
    // 1つの Uint8Array に 0x12 物理パケットを2つ連結して1回 dispatch、nowMs は常に 1_000_000
    // zipSamples(client.eegReadings) の timestamp を集め、全隣接差が 1000/256 に toBeCloseTo(6)

    it('OPTICAL: early-arriving packet does not go backward (report 2.2)', ...)
    // 0x34 パケット。nowMs: 1_000_031.25 → 1_000_030
    // opticalReadings の timestamp: 2つ目のパケットの基準 = 1つ目の基準 + 3*1000/64

    it('ACC_GYRO: two 0x47 packets in one notification keep nominal spacing', ...)
    // nowMs 固定、2つ目のパケット基準 = 1つ目 + samples*1000/freqHz（SENSOR_CONFIG[0x47] の値）

    it('injectMarker defaults to the same clock as sensor data', ...)
    // nowMs を 123_456.5 に固定 → injectMarker('x') で eventMarkers に timestamp 123_456.5
});
```

パケット長・サンプル数・周波数は `src/lib/athena-constants.ts` の `SENSOR_CONFIG` から取ること（ハードコードしない）。

- [ ] **Step 2: テストが落ちることを確認**

Run: `npx jest src/muse-athena.spec.ts`
Expected: `nowMs` が存在しないため spy 作成で FAIL

- [ ] **Step 3: 実装**

`private nowMs(): number` を追加し、上記4か所の `Date.now()` / `new Date().getTime()` を `this.nowMs()` に置換。`injectMarker` は既定引数で `this` を参照できるので `timestamp: number = this.nowMs()` とする。

- [ ] **Step 4: テストが通ることを確認**

Run: `npm test`
Expected: lint エラーなし、全テスト PASS

- [ ] **Step 5: ドキュメント更新**

`docs/ATHENA_TIMESTAMP_FIX.md` の末尾に「2026-12-02 更新」節を追加：(A)(B) の削除理由（1通知に複数パケット→同一到着時刻→時刻逆戻り）、現在のルール3行、時計を `performance.timeOrigin + performance.now()` にしたこと、実時間より先行した場合は補正しない既知の性質。

- [ ] **Step 6: Commit**

```bash
git add src/muse-athena.ts src/muse-athena.spec.ts docs/ATHENA_TIMESTAMP_FIX.md
git commit -m "fix: use monotonic performance clock for Athena timestamps and markers"
```
