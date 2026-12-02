/**
 * Per-stream sample clock for Athena sensor packets.
 *
 * Timestamps advance in even steps of the estimated sample period and never move backward.
 * Host arrival time (BLE notifications, jittered by tens of ms and bundling several packets)
 * is used only to keep the clock near real time:
 *
 * - Cold start: backdate from arrival over this packet and every later sample of the same
 *   stream in the same notification (the notification's last sample was taken before arrival).
 * - Clock ahead of arrival (a sample would be stamped after it arrived): shorten the step by
 *   exactly the lead, capped at SLEW_FRACTION of a step, so the clock converges without going back.
 * - Clock more than RESYNC_MS behind arrival (stall, dropped data): resync to arrival, still
 *   after the previous packet.
 * - Rate estimation: devices do not sample at exactly the nominal rate (Athena optics run at
 *   ~64.4 Hz). Every WINDOW_MS the least-latency packet (lower envelope of arrival minus nominal
 *   sample time) is recorded; a least-squares slope over the last MAX_WINDOWS windows gives the
 *   effective period, clamped to MAX_RATE_DEVIATION of nominal.
 */
const SLEW_FRACTION = 0.02;
const RESYNC_MS = 1000;
const WINDOW_MS = 1000;
const MAX_WINDOWS = 60;
const MIN_WINDOWS = 10;
const MAX_RATE_DEVIATION = 0.02;

interface EnvelopePoint {
    x: number; // arrival time
    y: number; // arrival - samples * nominal period
}

export class StreamClock {
    private readonly nominalPeriod: number;
    private period: number;
    private last: number | null = null;
    private sampleCount = 0;
    private windows: EnvelopePoint[] = [];
    private windowStart: number | null = null;
    private windowMin: EnvelopePoint | null = null;

    constructor(nominalRateHz: number) {
        this.nominalPeriod = 1000 / nominalRateHz;
        this.period = this.nominalPeriod;
    }

    /** Current estimated sample period in milliseconds. */
    get periodMs(): number {
        return this.period;
    }

    reset(): void {
        this.period = this.nominalPeriod;
        this.last = null;
        this.sampleCount = 0;
        this.resetEstimatorWindows();
    }

    /**
     * Timestamp (epoch ms) of the first sample of a packet.
     * @param arrival host time the notification carrying this packet arrived
     * @param nSamples samples in this packet
     * @param samplesAfter samples of this stream in later packets of the same notification
     */
    next(arrival: number, nSamples: number, samplesAfter = 0): number {
        const p = this.period;
        const tail = (nSamples - 1 + samplesAfter) * p;
        let base: number;
        if (this.last === null) {
            base = arrival - tail;
        } else {
            const step = nSamples * p;
            const next = this.last + step;
            if (arrival - this.last > RESYNC_MS) {
                base = Math.max(arrival - tail, next);
                this.resetEstimatorWindows();
            } else {
                const lead = next + tail - arrival;
                base = lead > 0 ? next - Math.min(lead, step * SLEW_FRACTION) : next;
            }
        }
        this.last = base;
        this.updateEstimator(arrival, nSamples, samplesAfter);
        return base;
    }

    private resetEstimatorWindows(): void {
        this.windows = [];
        this.windowStart = null;
        this.windowMin = null;
    }

    private updateEstimator(arrival: number, nSamples: number, samplesAfter: number): void {
        this.sampleCount += nSamples;
        const point = { x: arrival, y: arrival - (this.sampleCount + samplesAfter) * this.nominalPeriod };

        if (this.windowStart === null) this.windowStart = arrival;
        if (arrival - this.windowStart >= WINDOW_MS) {
            if (this.windowMin) this.windows.push(this.windowMin);
            if (this.windows.length > MAX_WINDOWS) this.windows.shift();
            this.windowStart = arrival;
            this.windowMin = null;
            if (this.windows.length >= MIN_WINDOWS) this.period = this.estimatePeriod();
        }
        if (!this.windowMin || point.y < this.windowMin.y) this.windowMin = point;
    }

    private estimatePeriod(): number {
        const n = this.windows.length;
        const mx = this.windows.reduce((s, w) => s + w.x, 0) / n;
        const my = this.windows.reduce((s, w) => s + w.y, 0) / n;
        let sxy = 0;
        let sxx = 0;
        for (const w of this.windows) {
            sxy += (w.x - mx) * (w.y - my);
            sxx += (w.x - mx) ** 2;
        }
        if (sxx === 0) return this.period;
        // along the envelope y = (x - c) * (1 - nominal / true)  =>  true = nominal / (1 - slope)
        const estimated = this.nominalPeriod / (1 - sxy / sxx);
        const min = this.nominalPeriod / (1 + MAX_RATE_DEVIATION);
        const max = this.nominalPeriod / (1 - MAX_RATE_DEVIATION);
        return Math.min(max, Math.max(min, estimated));
    }
}
