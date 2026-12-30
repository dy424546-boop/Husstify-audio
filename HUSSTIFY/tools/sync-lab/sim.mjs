#!/usr/bin/env node
/**
 * Run with:  node tools/sync-lab/sim.mjs [--verbose]
 *
 * Part 1 asserts the algorithms against fixed vectors (the same vectors are
 * repeated in core/src/{clock,jitter,protocol}.rs `#[cfg(test)]` modules).
 * Part 2 runs a 60-second two-device session with drift, jitter and loss and
 * reports the numbers the native apps must hit.
 */
import {
  ClockSync, PlayoutScheduler, encodePacket, decodePacket, seqGap, HEADER_LEN
} from './algorithms.mjs';

const VERBOSE = process.argv.includes('--verbose');
let failures = 0;

function ok(name, cond, detail = '') {
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

console.log('— clock sync —');
{
  // Perfectly symmetric network: 10 ms each way, 1 ms host processing, host 250 ms ahead.
  const c = new ClockSync();
  const s = c.observe(1000, 1260, 1261, 1021);
  ok('symmetric rtt', near(s.rttMs, 20, 1e-9), `${s.rttMs}`);
  ok('symmetric offset', near(s.offsetMs, 250, 1e-9), `${s.offsetMs}`);
  ok('to_listener_ms', near(c.toListenerMs(1260, 1021), 1010, 1e-9));

  // Asymmetric path (5 ms out, 15 ms back) biases the estimate by half the asymmetry.
  const a = new ClockSync();
  const as = a.observe(1000, 1005, 1005, 1020);
  ok('asymmetry bias is half the skew', near(as.offsetMs, -5, 1e-9), `${as.offsetMs}`);
}
{
  // The cleanest round trip wins; a noisier probe is stored but never becomes "best".
  const c = new ClockSync();
  c.observe(0, 30, 30, 60);                 // rtt 60
  c.observe(0, 5, 5, 10);                   // rtt 10  <-- cleanest
  const noisy = c.observe(0, 100, 100, 200); // rtt 200 -> stored, not best
  ok('keeps the cleanest round trip', c.rttMs() === 10 && noisy !== null, `best rtt ${c.rttMs()}`);
}
{
  const c = new ClockSync();
  ok('rejects negative rtt', c.observe(1000, 0, 0, 999) === null);
  ok('rejects implausible offset', c.observe(0, 1e7, 1e7, 0) === null);
  ok('rejects non-finite', c.observe(0, Number.NaN, 1, 2) === null);
  ok('not ready before 3 samples', c.isReady() === false);
}
{
  // Offset creeping 0.1 ms every 2 s == 50 ppm.
  const c = new ClockSync();
  let offset = 100;
  for (let i = 0; i < 12; i += 1) {
    const t4 = 5000 + i * 2000;
    c.observe(t4 - 20, t4 + offset - 10, t4 + offset - 10, t4);
    offset += 0.1;
  }
  ok('drift estimate (regression)', near(c.driftPpm, 50, 2), `${c.driftPpm.toFixed(1)} ppm`);
  ok('projected offset tracks drift', c.projectedOffsetMs(5000 + 12 * 2000) > (c.rawOffsetMs?.() ?? 0));
  ok('ready after 3+ samples', c.isReady() === true);
}
{
  // A short baseline must not produce a drift claim.
  const c = new ClockSync();
  for (let i = 0; i < 6; i += 1) {
    const t4 = 1000 + i * 200;
    c.observe(t4 - 10, t4 - 10, t4 - 10, t4);
  }
  ok('no drift claim below the baseline', c.driftPpm === 0, `${c.driftPpm} ppm`);
}

console.log('\n— playout scheduler —');
{
  const j = new PlayoutScheduler({ startBufferMs: 60 });
  ok('waits while early', j.decide(1000, 1000, 0).action === 'wait');
  ok('plays when due', j.decide(1000, 1060, 0).action === 'play');
  ok('drops beyond max lateness', j.decide(1000, 1090, 0).action === 'late');
  ok('due uses buffer', near(j.dueMs(1000, 250), 1000 - 250 + 60, 1e-9));

  const grown = new PlayoutScheduler({ startBufferMs: 60 });
  grown.onStarved(); grown.onStarved(); grown.onStarved();
  ok('buffer grows on starvation', near(grown.bufferMs, 80, 1e-9), `${grown.bufferMs}`);

  const shrunk = new PlayoutScheduler({ startBufferMs: 100 });
  for (let i = 0; i < 200; i += 1) shrunk.onPlayed();
  ok('buffer shrinks after clean run', near(shrunk.bufferMs, 95, 1e-9), `${shrunk.bufferMs}`);

  const capped = new PlayoutScheduler({ startBufferMs: 60, maxBufferMs: 300 });
  for (let i = 0; i < 400; i += 1) capped.onStarved();
  ok('buffer capped at max', capped.bufferMs === 300, `${capped.bufferMs}`);

  const floored = new PlayoutScheduler({ startBufferMs: 60, minBufferMs: 40 });
  for (let i = 0; i < 5000; i += 1) floored.onPlayed();
  ok('buffer floored at min', floored.bufferMs === 40, `${floored.bufferMs}`);
}

console.log('\n— packet framing —');
{
  const payload = Buffer.from([1, 2, 3, 4, 5, 6]);
  const buf = encodePacket(65535, 123456, payload);
  const dec = decodePacket(buf);
  ok('round trip', dec.seq === 65535 && dec.hostMs === 123456 && dec.payload.equals(payload));
  ok('header length', buf.length === HEADER_LEN + payload.length);
  ok('rejects short buffer', decodePacket(Buffer.alloc(4)) === null);
  ok('rejects bad magic', decodePacket(Buffer.from([0, 1, 0, 0, 0, 0, 0, 1])) === null);
  ok('seq gap wraps', seqGap(65534, 1) === 3 && seqGap(10, 12) === 2);
}

// ---------------------------------------------------------------------------
// Simulated session: 60 s, two listeners, drifting clocks, jittery networks.
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simulate({ driftPpm, baseDelayMs, jitterMs, lossPct, seed }) {
  const rand = mulberry32(seed);
  const skewMs = 40_000 + rand() * 10_000;          // device boot time, unrelated to host
  const toListener = (hostMs) => skewMs + hostMs * (1 + driftPpm * 1e-6);
  const jitter = () => (rand() < 0.02 ? jitterMs * 4 : jitterMs * rand());
  const oneWay = () => baseDelayMs + jitter();

  const clock = new ClockSync();
  const scheduler = new PlayoutScheduler({ startBufferMs: 60 });
  const played = new Map();     // host frame time -> real play time
  const latencies = [];
  let dropped = 0;

  const probes = [];
  for (let i = 0; i < 120; i += 1) probes.push(i * 500 + 200);

  const FRAME_MS = 20;
  const frames = [];
  for (let t = 0; t < 60_000; t += FRAME_MS) frames.push(t);

  const events = [];
  probes.forEach((t) => events.push({ t, kind: 'probe' }));
  frames.forEach((t) => events.push({ t, kind: 'frame' }));
  events.sort((a, b) => a.t - b.t);

  for (const ev of events) {
    if (ev.kind === 'probe') {
      const out = oneWay();
      const back = oneWay();
      const t1 = toListener(ev.t);
      const t2 = ev.t + out;
      const t3 = t2 + 0.2;
      const t4 = toListener(ev.t + out + 0.2 + back);
      clock.observe(t1, t2, t3, t4);
      continue;
    }
    if (rand() * 100 < lossPct) { scheduler.onStarved(); continue; }

    const arrivalReal = ev.t + oneWay();
    const now = toListener(arrivalReal);
    const offset = clock.projectedOffsetMs(now);
    if (offset === null) continue;

    const decision = scheduler.decide(ev.t, now, offset);
    if (decision.action === 'late') { scheduler.onDropped(); dropped += 1; continue; }
    if (decision.action === 'wait') {
      // Playout happens at `due` on the listener clock; convert back to real time.
      const playReal = (decision.dueMs - skewMs) / (1 + driftPpm * 1e-6);
      played.set(ev.t, playReal);
      latencies.push(playReal - ev.t);
    } else {
      played.set(ev.t, arrivalReal);
      latencies.push(arrivalReal - ev.t);
    }
    scheduler.onPlayed();
  }

  latencies.sort((a, b) => a - b);
  const pick = (q) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))];
  return {
    label: `drift ${driftPpm} ppm · ${baseDelayMs}±${jitterMs} ms · ${lossPct}% loss`,
    played,
    drift: clock.driftPpm,
    p50: pick(0.5),
    p95: pick(0.95),
    max: latencies[latencies.length - 1],
    dropped,
    frames: latencies.length,
    buffer: scheduler.bufferMs
  };
}

console.log('\n— 60 s simulated session —');
const configs = [
  { name: 'phone on 5 GHz Wi-Fi', driftPpm: 12, baseDelayMs: 6, jitterMs: 3, lossPct: 0.5, seed: 7 },
  { name: 'laptop on same Wi-Fi', driftPpm: -35, baseDelayMs: 9, jitterMs: 6, lossPct: 1.5, seed: 11 },
  { name: 'worse case (congested)', driftPpm: 80, baseDelayMs: 25, jitterMs: 15, lossPct: 4, seed: 23 }
];

const runs = configs.map((c) => ({ ...c, result: simulate(c) }));
for (const run of runs) {
  const r = run.result;
  console.log(
    `${run.name.padEnd(24)} p50 ${r.p50.toFixed(1).padStart(6)} ms · p95 ${r.p95.toFixed(1).padStart(6)} ms` +
    ` · max ${r.max.toFixed(1).padStart(6)} ms · drops ${String(r.dropped).padStart(3)}/${r.frames}` +
    ` · buffer ${r.buffer.toFixed(0)} ms · drift ${r.drift.toFixed(0)} ppm`
  );
}

// Cross-device sync: how far apart the two best devices play the same frame.
const a = runs[0].result.played;
const b = runs[1].result.played;
const spreads = [];
for (const [frame, tA] of a) {
  const tB = b.get(frame);
  if (tB !== undefined) spreads.push(Math.abs(tA - tB));
}
spreads.sort((x, y) => x - y);
const spread = (q) => spreads[Math.min(spreads.length - 1, Math.floor(q * spreads.length))];

console.log(
  `\ncross-device spread           p50 ${spread(0.5).toFixed(1)} ms · p95 ${spread(0.95).toFixed(1)} ms` +
  ` · max ${spreads[spreads.length - 1].toFixed(1)} ms over ${spreads.length} shared frames`
);
console.log(
  `target: p95 under 20 ms on LAN → ${spread(0.95) <= 20 ? 'MET' : 'MISSED'}`
);

if (VERBOSE) {
  console.log('\nfirst 12 shared-frame spreads:', spreads.slice(0, 12).map((v) => v.toFixed(1)).join(', '));
}

console.log(`\n${failures === 0 ? 'ALL ALGORITHM CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures ? 1 : 0);
