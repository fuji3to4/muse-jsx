# OPTICAL Demo Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a separate live OPTICAL graph panel to the demo Graph view for Athena devices without changing EEG behavior or introducing unbounded memory growth.

**Architecture:** Keep `demo\src\App.tsx` as the integration point, but move new live-graph data shaping into a small pure helper module so the ring-buffer behavior is unit-testable. Reuse the existing Recharts-based graph rendering for both signal types, export Athena optical channel labels from the library, and gate the OPTICAL panel to Athena graph mode only.

**Tech Stack:** TypeScript, React 19, RxJS 7, Recharts, Jest, ts-jest, Vite

---

## File structure

- **Modify:** `src\muse-athena.ts`
  - Re-export `selectOpticsChannels` so the demo can use library-owned Athena optical labels.
- **Modify:** `src\index.ts`
  - Re-export `selectOpticsChannels` from the package root.
- **Modify:** `src\muse-athena.spec.ts`
  - Cover the new export and confirm Athena optical packets produce channel-shaped samples the demo can graph.
- **Create:** `demo\src\graph-model.ts`
  - Hold pure helpers for capped live-chart buffers and channel visibility defaults.
- **Create:** `demo\src\graph-model.spec.ts`
  - Unit-test the helper behavior without needing a TSX test harness.
- **Modify:** `demo\src\App.tsx`
  - Subscribe to Athena `opticalReadings`, keep a separate OPTICAL display buffer, render the new panel, and clear state on disconnect/mode changes.

### Task 1: Export Athena OPTICAL labels and packet shape

**Files:**
- Modify: `src\muse-athena.ts`
- Modify: `src\index.ts`
- Test: `src\muse-athena.spec.ts`

- [ ] **Step 1: Write the failing tests in `src\muse-athena.spec.ts`**

```ts
import { TextDecoder as UtilTextDecoder, TextEncoder as UtilTextEncoder } from 'node:util';
import { DeviceMock, WebBluetoothMock } from 'web-bluetooth-mock';

import {
    ATHENA_PRESETS,
    MuseAthenaClient,
    channelNames,
    selectOpticsChannels,
} from './muse-athena';

declare const global: any;

function packUnsignedValues(values: number[], bitWidth: number): Uint8Array {
    const totalBits = values.length * bitWidth;
    const out = new Uint8Array(Math.ceil(totalBits / 8));

    values.forEach((value, valueIndex) => {
        for (let bitIndex = 0; bitIndex < bitWidth; bitIndex++) {
            if ((value >> bitIndex) & 1) {
                const totalBitOffset = valueIndex * bitWidth + bitIndex;
                const byteOffset = Math.floor(totalBitOffset / 8);
                const bitInByte = totalBitOffset % 8;
                out[byteOffset] |= 1 << bitInByte;
            }
        }
    });

    return out;
}

describe('MuseAthenaClient', () => {
    let museDevice: DeviceMock;

    beforeEach(() => {
        museDevice = new DeviceMock('Muse-Test', [0xfe8d]);
        global.navigator = global.navigator || {};
        global.navigator.bluetooth = new WebBluetoothMock([museDevice]);
        if (typeof global.TextEncoder === 'undefined') {
            global.TextEncoder = UtilTextEncoder as any;
        }
        if (typeof global.TextDecoder === 'undefined') {
            global.TextDecoder = UtilTextDecoder as any;
        }
    });

    it('exports Athena optical labels for 8-channel optical packets', () => {
        expect(selectOpticsChannels(8)).toEqual([
            'LO_NIR',
            'RO_NIR',
            'LO_IR',
            'RO_IR',
            'LI_NIR',
            'RI_NIR',
            'LI_IR',
            'RI_IR',
        ]);
    });

    it('emits Athena optical readings with one value per optical sensor', async () => {
        const client = new MuseAthenaClient();
        const service = museDevice.getServiceMock(0xfe8d);
        const sensorCharacteristic = service.getCharacteristicMock('273e0013-4c4d-454d-96be-f03bac821358');
        const opticalValues = Array.from({ length: 16 }, (_, index) => index + 1);
        const payload = packUnsignedValues(opticalValues, 20);
        const packet = new Uint8Array(9 + 1 + 4 + payload.length);

        packet[1] = 9;
        packet[9] = 0x35;
        packet.set(payload, 14);

        await client.connect();

        const readings: Array<{ index: number; samples: number[] }> = [];
        client.opticalReadings.subscribe((reading) => {
            readings.push({ index: reading.index, samples: reading.samples });
        });

        sensorCharacteristic.value = new DataView(packet.buffer);
        sensorCharacteristic.dispatchEvent(new CustomEvent('characteristicvaluechanged'));

        expect(readings).toHaveLength(2);
        expect(readings[0].samples).toHaveLength(8);
        expect(readings[1].samples).toHaveLength(8);
    });
});
```

- [ ] **Step 2: Run the focused test file and confirm it fails**

Run: `npx jest --runInBand src/muse-athena.spec.ts`

Expected: FAIL with `selectOpticsChannels` missing from `./muse-athena`, plus no passing assertion yet for optical packet export coverage.

- [ ] **Step 3: Export the helper from `src\muse-athena.ts` and `src\index.ts`**

```ts
// src/muse-athena.ts
export { channelNames, opticalChannelNames, selectOpticsChannels } from './lib/athena-parser';
```

```ts
// src/index.ts
export {
    MuseAthenaClient,
    ATHENA_COMMANDS,
    ATHENA_PRESETS,
    opticalChannelNames,
    selectOpticsChannels,
    channelNames as athenaChannelNames,
} from './muse-athena';
```

- [ ] **Step 4: Re-run the focused test file**

Run: `npx jest --runInBand src/muse-athena.spec.ts`

Expected: PASS for the new export and optical packet shape tests, with the existing Athena tests still green.

- [ ] **Step 5: Commit the library-facing change**

```bash
git add src/muse-athena.ts src/index.ts src/muse-athena.spec.ts
git commit -m "feat: export athena optical labels"
```

### Task 2: Create a capped live-graph helper for OPTICAL data

**Files:**
- Create: `demo\src\graph-model.ts`
- Test: `demo\src\graph-model.spec.ts`

- [ ] **Step 1: Write the failing tests in `demo\src\graph-model.spec.ts`**

```ts
import type { AthenaOpticalReading } from 'muse-jsx';

import {
    appendOpticalReading,
    buildVisibleChannels,
    type GraphPoint,
} from './graph-model';

describe('graph-model', () => {
    it('caps optical graph history to the requested point count', () => {
        const readingA: AthenaOpticalReading = {
            index: 1,
            opticalChannel: 0,
            timestamp: 1000,
            samples: [0.1, 0.2, 0.3, 0.4],
        };
        const readingB: AthenaOpticalReading = {
            index: 2,
            opticalChannel: 0,
            timestamp: 1010,
            samples: [1.1, 1.2, 1.3, 1.4],
        };
        const readingC: AthenaOpticalReading = {
            index: 3,
            opticalChannel: 0,
            timestamp: 1020,
            samples: [2.1, 2.2, 2.3, 2.4],
        };

        let points: GraphPoint[] = [];
        points = appendOpticalReading(points, readingA, 2);
        points = appendOpticalReading(points, readingB, 2);
        points = appendOpticalReading(points, readingC, 2);

        expect(points).toHaveLength(2);
        expect(points[0]).toMatchObject({ index: 2, ch0: 1.1, ch3: 1.4 });
        expect(points[1]).toMatchObject({ index: 3, ch0: 2.1, ch3: 2.4 });
    });

    it('defaults optical channel visibility to true for every provided label', () => {
        expect(buildVisibleChannels(['LO_NIR', 'RO_NIR', 'LO_IR', 'RO_IR'])).toEqual([
            true,
            true,
            true,
            true,
        ]);
    });
});
```

- [ ] **Step 2: Run the demo helper tests and confirm they fail**

Run: `npx jest --runInBand demo/src/graph-model.spec.ts`

Expected: FAIL with `Cannot find module './graph-model'` or missing exported functions.

- [ ] **Step 3: Implement the helper in `demo\src\graph-model.ts`**

```ts
import type { AthenaOpticalReading } from 'muse-jsx';

export type GraphPoint = {
    index: number;
    timestamp: number;
    [key: string]: number;
};

export function appendOpticalReading(
    points: GraphPoint[],
    reading: AthenaOpticalReading,
    maxPoints: number,
): GraphPoint[] {
    const nextPoint: GraphPoint = {
        index: reading.index,
        timestamp: reading.timestamp,
    };

    reading.samples.forEach((value, channelIndex) => {
        nextPoint[`ch${channelIndex}`] = value;
    });

    const nextPoints = [...points, nextPoint];
    return nextPoints.slice(-maxPoints);
}

export function buildVisibleChannels(channelNames: string[]): boolean[] {
    return channelNames.map(() => true);
}
```

- [ ] **Step 4: Re-run the demo helper tests**

Run: `npx jest --runInBand demo/src/graph-model.spec.ts`

Expected: PASS with both capped-buffer and default-visibility assertions green.

- [ ] **Step 5: Commit the helper layer**

```bash
git add demo/src/graph-model.ts demo/src/graph-model.spec.ts
git commit -m "feat: add demo optical graph model"
```

### Task 3: Wire OPTICAL state and UI into the demo graph page

**Files:**
- Modify: `demo\src\App.tsx`
- Modify: `demo\src\graph-model.ts`
- Test: `demo\src\graph-model.spec.ts`

- [ ] **Step 1: Extend the helper test to cover reset-safe channel sizing**

```ts
import type { AthenaOpticalReading } from 'muse-jsx';

import {
    appendOpticalReading,
    buildVisibleChannels,
    deriveOpticalChannelNames,
} from './graph-model';

describe('graph-model', () => {
    it('derives library-backed optical labels from the current sample width', () => {
        expect(deriveOpticalChannelNames(4, ['LO_NIR', 'RO_NIR', 'LO_IR', 'RO_IR'])).toEqual([
            'LO_NIR',
            'RO_NIR',
            'LO_IR',
            'RO_IR',
        ]);
        expect(deriveOpticalChannelNames(0, ['LO_NIR'])).toEqual([]);
    });
});
```

- [ ] **Step 2: Run the helper test file and confirm the new assertion fails**

Run: `npx jest --runInBand demo/src/graph-model.spec.ts`

Expected: FAIL with `deriveOpticalChannelNames` missing.

- [ ] **Step 3: Add the minimal helper and wire it through `demo\src\App.tsx`**

```ts
// demo/src/graph-model.ts
export function deriveOpticalChannelNames(channelCount: number, labels: string[]): string[] {
    return labels.slice(0, channelCount);
}
```

```ts
// demo/src/App.tsx
import {
    MuseClient,
    MuseAthenaClient,
    channelNames as museChannelNames,
    athenaChannelNames,
    ATHENA_PRESETS,
    AthenaPreset,
    zipSamples,
    selectOpticsChannels,
    type AthenaOpticalReading,
} from 'muse-jsx';
import { appendOpticalReading, buildVisibleChannels, deriveOpticalChannelNames } from './graph-model';

const OPTICAL_HISTORY_POINTS = 160;

function SignalGraph({
    data,
    visibleChannels,
    channelNames,
    yRange,
    showReferenceLine = true,
}: {
    data: Reading[];
    visibleChannels: boolean[];
    channelNames: string[];
    yRange: number;
    showReferenceLine?: boolean;
}) {
    if (data.length === 0) {
        return (
            <div style={{ height: 400, display: 'flex', justifyContent: 'center', alignItems: 'center', color: '#94a3b8', background: 'rgba(0,0,0,0.2)', borderRadius: '12px' }}>
                No Data Stream
            </div>
        );
    }

    return (
        <div className="glass-panel" style={{ height: 500, width: '100%', minWidth: 0, minHeight: 320, padding: '10px' }}>
            <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={320}>
                <LineChart data={data}>
                    <YAxis domain={[-yRange, yRange]} stroke="#475569" fontSize={12} allowDataOverflow />
                    {showReferenceLine && <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 4" />}
                    <Legend verticalAlign="top" height={36} />
                    {visibleChannels.map((visible, idx) =>
                        visible ? (
                            <Line
                                key={idx}
                                type="monotone"
                                dataKey={`ch${idx}`}
                                name={channelNames[idx] || `Ch ${idx + 1}`}
                                stroke={COLORS[idx % COLORS.length]}
                                dot={false}
                                isAnimationActive={false}
                                strokeWidth={1.5}
                            />
                        ) : null,
                    )}
                </LineChart>
            </ResponsiveContainer>
        </div>
    );
}

function useMuse(mode: 'muse' | 'athena', enableAux: boolean, view: 'graph' | 'logger', preset: AthenaPreset = 'p1045') {
    const [data, setData] = useState<Reading[]>([]);
    const [opticalData, setOpticalData] = useState<Reading[]>([]);
    const [opticalChannelCount, setOpticalChannelCount] = useState(0);

    useEffect(() => {
        if (!(clientRef.current instanceof MuseAthenaClient) || view !== 'graph' || status !== 'connected') {
            return;
        }

        const opticalSub = clientRef.current.opticalReadings.subscribe((reading: AthenaOpticalReading) => {
            setOpticalChannelCount(reading.samples.length);
            setOpticalData((prev) => appendOpticalReading(prev, reading, OPTICAL_HISTORY_POINTS));
        });

        return () => opticalSub.unsubscribe();
    }, [status, view]);

    useEffect(() => {
        setData([]);
        setOpticalData([]);
        setOpticalChannelCount(0);
    }, [mode, status, view]);

    return {
        connect,
        disconnect,
        status,
        battery,
        accelerometer,
        data,
        opticalData,
        opticalChannelCount,
        filterSettings,
        setFilterSettings,
        clientRef,
        filteredStream$,
    };
}

export default function App() {
    const [visibleChannels, setVisibleChannels] = useState<boolean[]>(new Array(8).fill(true));
    const [visibleOpticalChannels, setVisibleOpticalChannels] = useState<boolean[]>([]);
    const [yRange, setYRange] = useState(500);
    const [opticalYRange, setOpticalYRange] = useState(500);

    const {
        connect,
        disconnect,
        status,
        battery,
        accelerometer,
        data,
        opticalData,
        opticalChannelCount,
        filterSettings,
        setFilterSettings,
        clientRef,
        filteredStream$,
    } = useMuse(mode, enableAux, currentView === 'recording' ? 'graph' : currentView, selectedPreset);

    const opticalChannelNames = deriveOpticalChannelNames(
        opticalChannelCount,
        selectOpticsChannels(opticalChannelCount),
    );

    useEffect(() => {
        setVisibleOpticalChannels(buildVisibleChannels(opticalChannelNames));
    }, [opticalChannelNames]);

    const toggleOpticalChannel = (idx: number) => {
        setVisibleOpticalChannels((prev) => {
            const next = [...prev];
            next[idx] = !next[idx];
            return next;
        });
    };

    return (
        <>
            {/* existing Graph content */}
            <div className="glass-panel" style={{ padding: '24px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                    <h3 style={{ margin: 0 }}>EEG Channels</h3>
                </div>
                <SignalGraph data={data} visibleChannels={visibleChannels} channelNames={currentChannelNames} yRange={yRange} />
            </div>

            {mode === 'athena' && (
                <div className="glass-panel" style={{ padding: '24px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                        <h3 style={{ margin: 0 }}>OPTICAL Channels</h3>
                        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                            {visibleOpticalChannels.map((visible, idx) => (
                                <label key={idx} className="checkbox-wrapper">
                                    <input
                                        type="checkbox"
                                        checked={visible}
                                        onChange={() => toggleOpticalChannel(idx)}
                                        aria-label={`Toggle ${opticalChannelNames[idx]}`}
                                    />
                                    {opticalChannelNames[idx]}
                                </label>
                            ))}
                        </div>
                    </div>
                    <SignalGraph
                        data={opticalData}
                        visibleChannels={visibleOpticalChannels}
                        channelNames={opticalChannelNames}
                        yRange={opticalYRange}
                    />
                </div>
            )}
        </>
    );
}
```

- [ ] **Step 4: Re-run the helper test and then build the package used by the demo**

Run: `npx jest --runInBand demo/src/graph-model.spec.ts && npm run build`

Expected: PASS for `demo/src/graph-model.spec.ts`, then successful CommonJS and ESM build output from `npm run build`.

- [ ] **Step 5: Build the demo to catch JSX/type integration issues**

Run: `npm run build:demo`

Expected: Vite build succeeds and emits `dist-demo\`.

- [ ] **Step 6: Commit the demo UI wiring**

```bash
git add demo/src/App.tsx demo/src/graph-model.ts demo/src/graph-model.spec.ts
git commit -m "feat: show athena optical graph in demo"
```

### Task 4: Full verification and polish

**Files:**
- Modify: `demo\src\App.tsx` (only if validation exposes a defect)
- Test: `src\muse-athena.spec.ts`
- Test: `demo\src\graph-model.spec.ts`

- [ ] **Step 1: Run the repository verification suite**

Run: `npm test`

Expected: PASS for ESLint and Jest with no new failures in `src\muse-athena.spec.ts` or `demo\src\graph-model.spec.ts`.

- [ ] **Step 2: Rebuild the demo bundle from the freshly built library**

Run: `npm run build && npm run build:demo`

Expected: both commands PASS, and the generated demo bundle includes the OPTICAL panel code path.

- [ ] **Step 3: Manual browser check**

```text
1. Run `npm start`
2. Open http://localhost:4445/
3. Connect an Athena device
4. Confirm the Graph view shows:
   - the existing EEG panel
   - a second OPTICAL panel below it
   - independent channel toggles for OPTICAL
   - independent Y-axis range control for OPTICAL
5. Disconnect or switch mode and confirm the OPTICAL panel clears cleanly
```

- [ ] **Step 4: Make only validation-driven fixes if needed, then re-run the same command that failed**

```text
If `npx jest --runInBand demo/src/graph-model.spec.ts` fails, fix the helper or its expectations and rerun that exact command first.
If `npm run build` fails, fix the package export/type issue and rerun `npm run build`.
If `npm run build:demo` fails, fix the React/demo integration and rerun `npm run build:demo`.
If `npm test` fails, fix lint/test regressions and rerun `npm test`.
```

- [ ] **Step 5: Commit the validated result**

```bash
git add src/muse-athena.ts src/index.ts src/muse-athena.spec.ts demo/src/graph-model.ts demo/src/graph-model.spec.ts demo/src/App.tsx
git commit -m "fix: finalize optical demo graph"
```
