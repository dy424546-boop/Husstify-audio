#!/usr/bin/env node
/**
 * Parity test: the ClockSync class inlined in index.html must behave exactly
 * like the reference implementation in tools/sync-lab/algorithms.mjs (which is
 * itself mirrored by core/src/clock.rs).
 *
 * This catches the classic failure mode of a copied algorithm silently drifting
 * from its origin: the browser keeps working but stops agreeing with the Rust
 * core, and nobody notices until devices stop lining up.
 *
 * Run: node test/clock-sync.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.resolve(__dirname, '..');

function loadInlineClockSync() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const start = html.indexOf('const DRIFT_WINDOW');
  const end = html.indexOf('const clockSync = new ClockSync();');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Could not locate the inline ClockSync block in index.html');
  }
  const source = html.slice(start, end);
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${source}\nreturn ClockSync;`);
  return factory();
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

(async () => {
  const InlineClockSync = loadInlineClockSync();
  const { ClockSync: ReferenceClockSync } = await import(
    `file://${path.join(root, 'tools/sync-lab/algorithms.mjs')}`
  );

  check('inline class is extractable and constructible', () => {
    const clock = new InlineClockSync();
    assert.ok(clock, 'constructed');
    assert.deepStrictEqual(clock.samples, []);
    assert.strictEqual(clock.best, null);
  });

  check('shipped symmetric-path vector matches', () => {
    const clock = new InlineClockSync();
    const sample = clock.observe(1000, 1260, 1261, 1021);
    assert.ok(near(sample.rttMs, 20), `rtt ${sample.rttMs}`);
    assert.ok(near(sample.offsetMs, 250), `offset ${sample.offsetMs}`);
    assert.ok(clock.isReady() === false, 'one sample is not ready');
  });

  check('shipped asymmetry bias matches', () => {
    const clock = new InlineClockSync();
    assert.ok(near(clock.observe(1000, 1005, 1005, 1020).offsetMs, -5));
  });

  check('rejects impossible measurements', () => {
    const clock = new InlineClockSync();
    assert.strictEqual(clock.observe(1000, 0, 0, 999), null);
    assert.strictEqual(clock.observe(0, 1e7, 1e7, 0), null);
    assert.strictEqual(clock.observe(0, NaN, 1, 2), null);
  });

  check('agrees with the reference on 5000 random probes', () => {
    const rand = mulberry32(4242);
    const inline = new InlineClockSync();
    const reference = new ReferenceClockSync();

    for (let i = 0; i < 5000; i += 1) {
      const base = rand() * 1_000_000;
      // Some probes are physically impossible; both implementations must reject them.
      const poisoned = rand() < 0.08;
      const t1 = base;
      const out = rand() * 120;
      const back = rand() * 120;
      const t2 = poisoned ? base - 500 : t1 + out;
      const t3 = t2 + rand() * 2;
      const t4 = poisoned ? t1 - 10 : t1 + out + (t3 - t2) + back;

      const a = inline.observe(t1, t2, t3, t4);
      const b = reference.observe(t1, t2, t3, t4);

      if ((a === null) !== (b === null)) {
        throw new Error(`acceptance diverged at probe ${i}: inline=${a} reference=${b}`);
      }
      if (a === null) continue;
      assert.ok(near(a.rttMs, b.rttMs), `rtt diverged at ${i}`);
      assert.ok(near(a.offsetMs, b.offsetMs), `offset diverged at ${i}`);
      assert.ok(near(inline.rttMs(), reference.rttMs()), `best rtt diverged at ${i}`);
      assert.ok(
        Math.abs(inline.driftPpm - reference.driftPpm) < 1e-6,
        `drift diverged at ${i}: ${inline.driftPpm} vs ${reference.driftPpm}`
      );
      assert.strictEqual(inline.isReady(), reference.isReady());
    }
  });

  check('window stays bounded under a flood of probes', () => {
    const clock = new InlineClockSync();
    for (let i = 0; i < 500; i += 1) {
      const t = i * 10;
      clock.observe(t, t + 5, t + 5, t + 10);
    }
    assert.strictEqual(clock.samples.length, 64);
    assert.ok(clock.rttMs() <= 10.000001, `best rtt ${clock.rttMs()}`);
  });

  check('drift regression matches the reference on a drifting clock', () => {
    const inline = new InlineClockSync();
    const reference = new ReferenceClockSync();
    let offset = 50;
    for (let i = 0; i < 40; i += 1) {
      const t4 = 1000 + i * 2000;
      const t1 = t4 - 30;
      const t2 = t4 + offset - 15;
      const t3 = t4 + offset - 15;
      inline.observe(t1, t2, t3, t4);
      reference.observe(t1, t2, t3, t4);
      offset += 0.02;   // 10 ppm
    }
    assert.ok(Math.abs(inline.driftPpm - 10) < 1, `inline drift ${inline.driftPpm}`);
    assert.ok(Math.abs(inline.driftPpm - reference.driftPpm) < 1e-6);
  });

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
