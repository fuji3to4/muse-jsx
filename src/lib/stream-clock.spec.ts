import { StreamClock } from './stream-clock';

// Deterministic PRNG (mulberry32)
function makeRand(seed: number): () => number {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Prime a clock so its last packet base is exactly `base` (single packet, nothing after it). */
function primed(rateHz: number, base: number, nSamples: number): StreamClock {
    const clock = new StreamClock(rateHz);
    clock.next(base + ((nSamples - 1) * 1000) / rateHz, nSamples);
    return clock;
}

interface SimOptions {
    trueRateHz: number;
    nominalRateHz: number;
    nSamples: number;
    packetsPerNotification: number;
    durationMs: number;
    latency: (elapsedMs: number) => number;
}

/**
 * Simulates a device sampling at trueRateHz whose packets are bundled into BLE notifications
 * delivered after a random latency. Returns per-packet [trueBase, base] pairs.
 */
function simulate(clock: StreamClock, o: SimOptions): Array<[number, number]> {
    const truePeriod = 1000 / o.trueRateHz;
    const t0 = 1_000_000;
    const out: Array<[number, number]> = [];
    let k = 0;
    while (k * o.nSamples * truePeriod < o.durationMs) {
        const bundle = Array.from(
            { length: o.packetsPerNotification },
            (_, j) => t0 + (k + j) * o.nSamples * truePeriod,
        );
        const lastSampleOfBundle = bundle[bundle.length - 1] + (o.nSamples - 1) * truePeriod;
        const arrival = lastSampleOfBundle + o.latency(lastSampleOfBundle - t0);
        bundle.forEach((trueBase, j) => {
            const samplesAfter = (bundle.length - 1 - j) * o.nSamples;
            out.push([trueBase, clock.next(arrival, o.nSamples, samplesAfter)]);
        });
        k += o.packetsPerNotification;
    }
    return out;
}

describe('StreamClock', () => {
    describe('basic stepping (estimator not yet active)', () => {
        it('backdates the first packet from its arrival', () => {
            const clock = new StreamClock(256);
            expect(clock.next(1000, 4)).toBeCloseTo(1000 - (3 * 1000) / 256, 6);
        });

        it('backdates the first packet over the samples still to come in the same notification', () => {
            const clock = new StreamClock(256);
            // 2 samples in this packet + 4 more in later packets of the same notification
            expect(clock.next(1000, 2, 4)).toBeCloseTo(1000 - (5 * 1000) / 256, 6);
        });

        it('keeps exact nominal spacing while the clock is behind arrival', () => {
            const clock = primed(64, 1000, 3);
            expect(clock.next(1080, 3)).toBeCloseTo(1046.875, 6);
        });

        it('never goes backward when arrival equals or precedes the last base', () => {
            for (const arrival of [1000, 990]) {
                const clock = primed(256, 1000, 4);
                const base = clock.next(arrival, 4);
                expect(base).toBeGreaterThan(1000 + (3 * 1000) / 256);
                expect(base).toBeCloseTo(1000 + ((4 * 1000) / 256) * 0.98, 6);
            }
        });

        it('slews when the samples still to come in the notification would land after arrival', () => {
            const clock = primed(64, 1000, 3);
            // next base 1046.875; its own last sample 1078.125 <= 1080, but 3 more samples follow -> 1125 > 1080
            expect(clock.next(1080, 3, 3)).toBeCloseTo(1000 + 46.875 * 0.98, 6);
        });

        it('shortens the step only by the lead when the clock is slightly ahead', () => {
            const clock = primed(256, 1000, 2);
            // next base 1007.8125, its last sample 1011.71875; arrival 0.1 ms earlier than that
            expect(clock.next(1011.61875, 2)).toBeCloseTo(1007.8125 - 0.1, 6);
        });

        it('resync after a >1s gap is near arrival and still after the previous packet', () => {
            const clock = primed(64, 1000, 3);
            const base = clock.next(2001.5, 3);
            expect(base).toBeCloseTo(2001.5 - (2 * 1000) / 64, 6);
            expect(base).toBeGreaterThanOrEqual(1000 + (3 * 1000) / 64);
        });

        it('starts at the nominal period and returns to it on reset', () => {
            const clock = new StreamClock(64);
            expect(clock.periodMs).toBeCloseTo(15.625, 9);
            simulate(clock, {
                trueRateHz: 64.4,
                nominalRateHz: 64,
                nSamples: 3,
                packetsPerNotification: 2,
                durationMs: 60_000,
                latency: () => 20,
            });
            expect(clock.periodMs).not.toBeCloseTo(15.625, 3);
            clock.reset();
            expect(clock.periodMs).toBeCloseTo(15.625, 9);
            expect(clock.next(5000, 3)).toBeCloseTo(5000 - 2 * 15.625, 6);
        });
    });

    describe('rate estimation', () => {
        it('learns a device rate that differs from nominal (optics ~64.4 Hz) and stops slewing', () => {
            const clock = new StreamClock(64);
            const rand = makeRand(7);
            const result = simulate(clock, {
                trueRateHz: 64.4,
                nominalRateHz: 64,
                nSamples: 3,
                packetsPerNotification: 2,
                durationMs: 120_000,
                latency: () => 10 + rand() * 120,
            });
            expect(clock.periodMs).toBeCloseTo(1000 / 64.4, 2);

            // after the estimator has settled (last minute): spacing almost always at the estimated period
            const tail = result.filter(([t]) => t > 1_000_000 + 60_000);
            let slews = 0;
            for (let i = 1; i < tail.length; i++) {
                const step = tail[i][1] - tail[i - 1][1];
                expect(step).toBeGreaterThan(0);
                if (step < 3 * clock.periodMs * 0.99) slews++;
            }
            expect(slews / tail.length).toBeLessThan(0.02);
            // and it tracks real time
            for (const [trueBase, base] of tail) expect(Math.abs(base - trueBase)).toBeLessThan(150);
        });

        it('bundled EEG (5 packets per notification): starts within latency of real time, then keeps near-uniform spacing', () => {
            const clock = new StreamClock(256);
            const rand = makeRand(3);
            const result = simulate(clock, {
                trueRateHz: 256,
                nominalRateHz: 256,
                nSamples: 2,
                packetsPerNotification: 5,
                durationMs: 60_000,
                latency: () => 10 + rand() * 60,
            });
            // cold start backdates over the whole notification, so the first packet is late only by latency
            expect(result[0][1] - result[0][0]).toBeGreaterThanOrEqual(10);
            expect(result[0][1] - result[0][0]).toBeLessThanOrEqual(70);

            // after 20 s, almost every packet boundary is within 1% of the estimated step
            const tail = result.filter(([t]) => t > 1_000_000 + 20_000);
            const step = 2 * clock.periodMs;
            let irregular = 0;
            for (let i = 1; i < tail.length; i++) {
                if (Math.abs(tail[i][1] - tail[i - 1][1] - step) > step * 0.01) irregular++;
            }
            expect(irregular / tail.length).toBeLessThan(0.01);
        });

        it('clamps the estimated rate to within 2% of nominal', () => {
            const clock = new StreamClock(64);
            simulate(clock, {
                trueRateHz: 70,
                nominalRateHz: 64,
                nSamples: 3,
                packetsPerNotification: 1,
                durationMs: 60_000,
                latency: () => 20,
            });
            expect(clock.periodMs).toBeGreaterThanOrEqual(15.625 / 1.02 - 1e-9);
        });

        it('keeps the estimate sane across a dropped-data gap (resync)', () => {
            const clock = new StreamClock(64);
            const truePeriod = 1000 / 64.4;
            const t0 = 1_000_000;
            let k = 0;
            const feed = (untilMs: number) => {
                for (; k * 3 * truePeriod < untilMs; k++) {
                    const trueBase = t0 + k * 3 * truePeriod;
                    clock.next(trueBase + 2 * truePeriod + 20, 3);
                }
            };
            feed(40_000);
            k += Math.round(3000 / (3 * truePeriod)); // 3 s of packets lost
            feed(80_000);
            expect(clock.periodMs).toBeCloseTo(truePeriod, 2);
        });

        it('stays monotonic and bounded over 1 hour of jittered arrivals with ±100ppm rate error', () => {
            for (const rateErr of [-100e-6, 0, 100e-6]) {
                const clock = new StreamClock(64);
                const rand = makeRand(12345);
                const result = simulate(clock, {
                    trueRateHz: 64 * (1 + rateErr),
                    nominalRateHz: 64,
                    nSamples: 3,
                    packetsPerNotification: 1,
                    durationMs: 3_600_000,
                    latency: () => rand() * 50,
                });
                let maxError = 0;
                for (let i = 0; i < result.length; i++) {
                    if (i > 0) expect(result[i][1]).toBeGreaterThan(result[i - 1][1] + 2 * 15.625 * 0.97);
                    maxError = Math.max(maxError, Math.abs(result[i][1] - result[i][0]));
                }
                // the estimator now follows the rate error, so only latency/jitter remains
                expect(maxError).toBeLessThan(100);
            }
        });

        it('recovers real time after a buffered burst following a 1.5s stall', () => {
            const clock = new StreamClock(256);
            const period = 1000 / 256;
            const step = 2 * period;
            const t0 = 1_000_000;
            const stallStart = t0 + 10_000;
            const stallEnd = stallStart + 1500;
            let prevLastSample = -Infinity;
            let errorAt2MinAfter = NaN;
            for (let k = 0; k * step < 200_000; k++) {
                const trueBase = t0 + k * step;
                const sampledAt = trueBase + period;
                const arrival = sampledAt >= stallStart && sampledAt < stallEnd ? stallEnd : sampledAt + 20;
                const base = clock.next(arrival, 2);
                expect(base).toBeGreaterThan(prevLastSample);
                expect(Math.abs(base - trueBase)).toBeLessThan(1600);
                if (Number.isNaN(errorAt2MinAfter) && trueBase >= stallEnd + 120_000)
                    errorAt2MinAfter = base - trueBase;
                prevLastSample = base + period;
            }
            expect(Math.abs(errorAt2MinAfter)).toBeLessThan(50);
        });
    });

    describe('phase tracking (stamp - true sample time, floor latency 20 ms)', () => {
        const meanError = (result: Array<[number, number]>, fromMs: number) => {
            const tail = result.filter(([t]) => t > 1_000_000 + fromMs);
            return tail.reduce((s, [t, b]) => s + (b - t), 0) / tail.length;
        };
        const optics = (latency: (elapsedMs: number) => number, trueRateHz = 64, durationMs = 150_000) => ({
            trueRateHz,
            nominalRateHz: 64,
            nSamples: 3,
            packetsPerNotification: 3,
            durationMs,
            latency,
        });

        it('does not end up early after the latency floor drops by 60 ms', () => {
            const clock = new StreamClock(64);
            const rand = makeRand(11);
            const result = simulate(
                clock,
                optics((t) => (t < 30_000 ? 60 : 0) + 20 + rand() * 40),
            );
            const err = meanError(result, 90_000);
            expect(err).toBeGreaterThan(-5);
            expect(err).toBeLessThan(40);
        });

        it('holds real time when the latency floor rises by 120 ms (a latency step is not a rate change)', () => {
            const clock = new StreamClock(64);
            const rand = makeRand(12);
            const result = simulate(
                clock,
                optics((t) => (t < 30_000 ? 0 : 120) + 20 + rand() * 40),
            );
            const err = meanError(result, 90_000);
            expect(err).toBeGreaterThan(-5);
            expect(err).toBeLessThan(40);
        });

        it('never publishes a period estimate further from the true one than nominal is (startup anomaly)', () => {
            const clock = new StreamClock(64);
            const rand = makeRand(13);
            const truePeriod = 1000 / 64.4;
            let worst = 0;
            let biggestUpdate = 0;
            let previousPeriod = clock.periodMs;
            const latency = (t: number) => {
                worst = Math.max(worst, Math.abs(clock.periodMs - truePeriod));
                biggestUpdate = Math.max(biggestUpdate, Math.abs(clock.periodMs - previousPeriod));
                previousPeriod = clock.periodMs;
                return (t < 3000 ? 0 : 100) + 20 + rand() * 40;
            };
            simulate(clock, optics(latency, 64.4, 90_000));
            expect(worst).toBeLessThanOrEqual(Math.abs(15.625 - truePeriod) + 15.625 * 0.002);
            // each published change is at most 0.1% of nominal
            expect(biggestUpdate).toBeLessThanOrEqual(15.625 * 0.001 + 1e-9);
            expect(clock.periodMs).toBeCloseTo(truePeriod, 2);
        });

        it('stays bounded by the 1 s resync when the true rate is outside the ±2% estimate clamp', () => {
            for (const trueRateHz of [64 * 1.03, 64 * 0.97]) {
                const clock = new StreamClock(64);
                const rand = makeRand(14);
                const result = simulate(
                    clock,
                    optics(() => 20 + rand() * 40, trueRateHz, 300_000),
                );
                const tail = result.filter(([t]) => t > 1_000_000 + 30_000);
                const maxAbs = Math.max(...tail.map(([t, b]) => Math.abs(b - t)));
                expect(maxAbs).toBeLessThan(1100);
            }
        });

        it('keeps every sample ordered when packet sizes vary within a stream', () => {
            const clock = new StreamClock(64);
            const p = 1000 / 64;
            let trueTime = 1_000_000;
            let prev: { base: number; n: number } | null = null;
            for (let k = 0; k < 2000; k++) {
                const n = k % 2 === 0 ? 5 : 1;
                const arrival = trueTime + (n - 1) * p + 20;
                const base = clock.next(arrival, n);
                if (prev) expect(base).toBeGreaterThan(prev.base + (prev.n - 1) * clock.periodMs);
                prev = { base, n };
                trueTime += n * p;
            }
        });
    });
});
