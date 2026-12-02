/**
 * Per-stream sample clock for Athena sensor packets.
 *
 * Timestamps advance in even steps of the estimated sample period and never move backward.
 * Host arrival time (BLE notifications, jittered by tens of ms and bundling several packets)
 * is used only to keep the clock near real time. Phase (offset) and frequency (rate) are
 * corrected separately:
 *
 * Phase -- the residual `arrival - stamp of the notification's last sample` is the latency:
 * - Cold start: backdate from arrival over this packet and every later sample of the same
 *   stream in the same notification (the notification's last sample was taken before arrival).
 * - Clock ahead (residual < 0, a sample would be stamped after it arrived): shorten the step by
 *   exactly the lead, capped at SLEW_FRACTION of a step.
 * - A clock that is behind is not pulled forward: arrival times alone cannot tell a lagging
 *   clock from higher BLE latency, and following latency would stamp samples late.
 * - Clock more than RESYNC_MS behind arrival (stall, dropped data): resync to arrival, still
 *   after the previous packet.
 *
 * Frequency -- devices do not sample at exactly the nominal rate (Athena optics run at
 * ~64.4 Hz). Every WINDOW_MS the least-latency packet (lower envelope of arrival minus nominal
 * sample time) is recorded; a least-squares slope over the last MAX_WINDOWS windows gives the
 * effective period, clamped to MAX_RATE_DEVIATION of nominal and moved by at most
 * MAX_PERIOD_UPDATE per window so a disturbed early fit cannot be published as-is.
 * A step in the latency floor (the per-window change of the minimum residual jumping by more than LATENCY_STEP_MS
 * between windows) would read as a rate change, so the estimator windows are cleared.
 */
const SLEW_FRACTION = 0.02;
const RESYNC_MS = 1000;
const WINDOW_MS = 1000;
const MAX_WINDOWS = 60;
const MIN_WINDOWS = 10;
const MAX_RATE_DEVIATION = 0.02;
const MAX_PERIOD_UPDATE = 0.001;
const LATENCY_STEP_MS = 40;

interface EnvelopePoint {
    x: number; // arrival time
    y: number; // arrival - samples * nominal period
}

export class StreamClock {
    private readonly nominalPeriod: number;
    private period: number;
    private last: number | null = null;
    private lastSamples = 0;
    private sampleCount = 0;
    // frequency estimator
    private windows: EnvelopePoint[] = [];
    private windowStart: number | null = null;
    private windowMin: EnvelopePoint | null = null;
    // latency-step detection: residual minima are stored as (residual + phaseShift at that time)
    // so that slews applied in between do not look like latency changes
    private phaseShift = 0;
    private previousResidualMin: number | null = null;
    private previousResidualDelta: number | null = null;
    private residualMin: number | null = null;

    constructor(nominalRateHz: number) {
        this.nominalPeriod = 1000 / nominalRateHz;
        this.period = this.nominalPeriod;
    }

    /** Current estimated sample period in milliseconds (also used for the next step). */
    get periodMs(): number {
        return this.period;
    }

    reset(): void {
        this.period = this.nominalPeriod;
        this.last = null;
        this.lastSamples = 0;
        this.sampleCount = 0;
        this.resetWindows();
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
            // the previous packet's samples occupy lastSamples periods
            const step = this.lastSamples * p;
            const next = this.last + step;
            if (arrival - this.last > RESYNC_MS) {
                base = Math.max(arrival - tail, next);
                this.resetWindows();
            } else {
                const lead = next + tail - arrival;
                const adjust = lead > 0 ? -Math.min(lead, step * SLEW_FRACTION) : 0;
                base = next + adjust;
                this.phaseShift += adjust;
            }
        }
        this.last = base;
        this.lastSamples = nSamples;
        this.track(arrival, nSamples, samplesAfter, arrival - (base + tail));
        return base;
    }

    private resetWindows(): void {
        this.windows = [];
        this.windowStart = null;
        this.windowMin = null;
        this.previousResidualMin = null;
        this.previousResidualDelta = null;
        this.residualMin = null;
    }

    private track(arrival: number, nSamples: number, samplesAfter: number, residual: number): void {
        this.sampleCount += nSamples;
        const point = { x: arrival, y: arrival - (this.sampleCount + samplesAfter) * this.nominalPeriod };
        const normalizedResidual = residual + this.phaseShift;

        if (this.windowStart === null) this.windowStart = arrival;
        if (arrival - this.windowStart >= WINDOW_MS) {
            this.closeWindow();
            this.windowStart = arrival;
        }
        if (!this.windowMin || point.y < this.windowMin.y) this.windowMin = point;
        if (this.residualMin === null || normalizedResidual < this.residualMin) this.residualMin = normalizedResidual;
    }

    private closeWindow(): void {
        const residualMin = this.residualMin;
        this.residualMin = null;
        if (residualMin !== null && this.previousResidualMin !== null) {
            // a rate error moves the residual steadily (constant delta per window); a latency
            // step shows up as a sudden change in that delta
            const delta = residualMin - this.previousResidualMin;
            if (this.previousResidualDelta !== null && Math.abs(delta - this.previousResidualDelta) > LATENCY_STEP_MS) {
                // latency floor stepped: earlier envelope points no longer line up with later ones
                this.windows = [];
                this.windowMin = null;
                this.previousResidualDelta = null;
            } else {
                this.previousResidualDelta = delta;
            }
        }
        if (residualMin !== null) this.previousResidualMin = residualMin;

        if (this.windowMin) this.windows.push(this.windowMin);
        if (this.windows.length > MAX_WINDOWS) this.windows.shift();
        this.windowMin = null;
        if (this.windows.length >= MIN_WINDOWS) {
            const maxChange = this.nominalPeriod * MAX_PERIOD_UPDATE;
            const target = this.estimatePeriod();
            this.period += Math.max(-maxChange, Math.min(maxChange, target - this.period));
        }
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
