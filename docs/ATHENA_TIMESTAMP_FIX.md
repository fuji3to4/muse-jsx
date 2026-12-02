# Athena Timestamp Fix

## Problem

EEG timestamps had irregular gaps between packets. While same-index samples had correct 3.9ms intervals (1/256Hz), transitions between indices showed large, irregular gaps of tens of milliseconds.

### Root Cause

1. **BLE notification structure**: Athena sends multiple EEG packets per BLE notification
2. **Date.now() precision**: JavaScript's `Date.now()` has only millisecond precision
3. **Synchronous processing**: Multiple packets within a notification are processed in the same millisecond, resulting in identical timestamps

### Example of the Problem

```
Expected: 7.813ms between packets (2 samples / 256Hz)
Actual:   0.008ms, 1ms, 2ms, 9ms (irregular)
```

## Solution

### Approach: Packet Count-Based Timestamps

Instead of relying on `Date.now()` for each packet (which lacks precision), use a packet counter with fixed delta timing:

```typescript
// Initialize base timestamp on first packet
if (this.eegBaseTimestamp === 0) {
    this.eegBaseTimestamp = Date.now();
}

// Calculate timestamp based on packet count
const packetTimestamp = this.eegBaseTimestamp +
    (this.eegPacketCount * samples * 1000) / freqHz;

this.eegPacketCount++;
```

### Why This Works

1. **Consistent timing**: Fixed delta ensures uniform intervals
2. **Matches hardware sampling**: Based on actual device sampling rate
3. **Compatible with zip-samples.ts**: Uniform timestamps allow proper buffering
4. **Same as Classic Muse**: Proven approach from Muse 2 implementation

## Implementation Details

### State Variables

```typescript
// Packet count-based timestamp tracking
private eegPacketCount = 0;
private eegBaseTimestamp = 0;
private accGyroPacketCount = 0;
private accGyroBaseTimestamp = 0;
private opticalPacketCount = 0;
private opticalBaseTimestamp = 0;
```

### Timestamp Calculation

| Sensor Type | Frequency | Samples/Packet | Interval |
|-------------|-----------|----------------|----------|
| EEG | 256Hz | 2 | 7.8125ms |
| ACC_GYRO | 52Hz | 3 | 19.23ms |
| OPTICAL | 64Hz | 3 | 15.625ms |

### Reset on Disconnect

```typescript
disconnect() {
    this.eegPacketCount = 0;
    this.eegBaseTimestamp = 0;
    this.accGyroPacketCount = 0;
    this.accGyroBaseTimestamp = 0;
    this.opticalPacketCount = 0;
    this.opticalBaseTimestamp = 0;
    // ... disconnect BLE
}
```

## BrainFlow Comparison

### BrainFlow Approach (C++)

- Uses `GetSystemTimePreciseAsFileTime` (microsecond precision)
- Each packet gets independent high-resolution timestamp
- `get_sample_timestamp()` interpolates within each packet

### JavaScript Limitation

- `Date.now()` has only millisecond precision
- Cannot distinguish packets processed within same millisecond
- Solution: Use fixed delta based on sampling rate

## Technical Notes

### Why Not Date.now() for Each Packet?

```javascript
// Problem: Multiple calls in same millisecond return same value
const t1 = Date.now(); // 1785233537954
// ... process packet ...
const t2 = Date.now(); // 1785233537954 (same!)
```

### Why Fixed Delta is Correct

1. Device samples at fixed rate (256Hz for EEG)
2. BLE transmits at predictable intervals
3. Packet count directly correlates with sample count
4. Base timestamp provides absolute time reference

## Testing

After implementation, verify:

1. EEG timestamps show consistent 7.8125ms intervals
2. `zip-samples.ts` correctly groups readings by timestamp
3. Filtered samples have monotonic timestamps
4. No negative gaps in timestamp differences

## References

- BrainFlow Muse Athena implementation: `muse_athena.cpp`
- Classic Muse timestamp handling: `muse.cpp`
- Original issue: Timestamp gaps between indices

## Update (2026-12-02): timestamps never move backward

The arrival-time model ported from BrainFlow (`getPacketBaseTimestamp`) had two branches that
pulled the clock toward the arrival time: "arrival <= last base → return arrival" and
"arrival earlier than predicted → last + elapsed / nSamples". Because the client stored the
*first* sample of the previous packet (BrainFlow stores the last one), and because one BLE
notification often carries several packets that all get the same arrival time, these branches
regularly produced a base earlier than the previous packet's last sample — timestamps went
backward on EEG, ACC_GYRO and OPTICAL alike.

Current rules (`period = 1000 / rateHz`):

1. First packet (or after a reset): `arrival - (nSamples - 1) * period`
2. Clock lags arrival by more than 1 s: resync to `max(arrival - (nSamples - 1) * period, last + nSamples * period)`
3. Clock ahead of arrival (the packet's last sample, `next + (nSamples - 1) * period`, would be
   later than its arrival): `last + nSamples * period * 0.98` — the step is 2% shorter, so the
   clock slews back toward real time (~20 ms per second) without moving backward. This happens
   after a buffered burst following a stall, or when the first packet arrived with high latency.
4. Otherwise: `last + nSamples * period` — exact nominal spacing

Sample spacing never comes from arrival time. Arrival time (`Date.now()`, read through the
private `nowMs()`) only anchors the start and keeps the clock near real time. Data, the default
`injectMarker` timestamp and the classic `MuseClient` therefore share the wall clock.

Known properties:

- While slewing, the gap between the last sample of one packet and the first of the next is
  `(1 - 0.02 * nSamples) * period` (e.g. 0.96 period for EEG, 0.94 for optics).
- A clock that lags real time (device crystal slower than nominal) is only corrected by the 1 s
  resync: about 0.36 s per hour at 100 ppm, a few ms over a few minutes.

## Update (2026-12-02, later): `StreamClock` — rate estimation and proportional slew

Field logs replayed through the rules above showed the 2% slew firing on ~10% of EEG packets and
25–40% of optics packets. Two causes:

1. **Cold start.** One notification carries 3–7 EEG packets; backdating from the *first* one
   started the clock ahead by up to ~50 ms.
2. **Optics rate.** The lower envelope of arrival times shows the optical stream runs at
   ~64.34–64.44 Hz, not 64 Hz, so a 15.625 ms clock gains 5–7 ms per second. (EEG measured
   255.88–256.03 Hz.)

The logic now lives in `src/lib/stream-clock.ts` (`StreamClock`, one per sensor type):

- Cold start backdates over this packet **and every later sample of the stream in the same
  notification**.
- Steps use the **estimated** period: every 1 s the least-latency packet (minimum of
  `arrival − samples × nominal period`) is recorded; after 10 windows a least-squares slope over
  the last 60 gives the effective period (clamped to ±2% of nominal, and moved by at most 0.1%
  of nominal per window so a disturbed early fit is not published as-is).
- When the clock is ahead of arrival, the step is shortened **only by the lead**, capped at 2% of
  the step (e.g. 3.906 → ≥3.75 ms for 2-sample EEG, ≥3.59 ms for 4-sample EEG).
- Resync after >1 s lag also clears the estimator windows (dropped data breaks the
  sample-count/time relation).

- A **latency step** (the per-window change of the minimum `arrival − stamp` jumping by more than
  40 ms) also clears the estimator windows. Otherwise a sudden drop in BLE latency was corrected
  twice — once by the slew and again by a falsely shorter period — leaving stamps permanently
  *earlier* than the true sample time (reviewed: −55 ms after a 60 ms drop).
- A clock that is behind is **not** pulled forward (only the 1 s resync does that): arrival times
  cannot tell a lagging clock from higher latency, and following latency would stamp samples late.
- Each step spans the **previous** packet's sample count, so streams whose packet sizes vary stay
  ordered.

Each EEG / ACC_GYRO / OPTICAL reading carries `samplePeriodMs`: the estimated period after this
packet's update, which is also the period of the next step. For EEG, `samples[i]` is at
`timestamp + i * samplePeriodMs` (`zipSamples` does this). ACC_GYRO and OPTICAL emit one reading
per sample with the packet's timestamp; the i-th reading sharing a timestamp is at
`timestamp + i * samplePeriodMs`. Use it instead of `1000 / 64` or `1000 / 52`.

Replaying the five field logs, after the first 20 s the share of packet boundaries more than 1%
off the estimated spacing is ≤1.4% for EEG and ≤2.1% for optics.

Known limits: a true rate outside ±2% of nominal, or losing more than 2% of packets, falls back to
the 1 s resync sawtooth; a latency drop smaller than 40 ms can still bias the estimate briefly.
