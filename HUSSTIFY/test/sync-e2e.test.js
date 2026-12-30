#!/usr/bin/env node
/**
 * End-to-end clock-sync test over the real server.
 *
 * Two socket.io clients act as the browser host and listener, using the exact
 * ClockSync class that index.html ships (extracted from the file). The host's
 * clock is deliberately offset by a known amount — the same thing that happens
 * between two real devices, where performance.now() origins differ.
 *
 * Run: PORT=3997 node server.js & node test/sync-e2e.test.js
 */
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');

const URL = 'http://127.0.0.1:3997';
const ORIGIN = 'http://127.0.0.1:3997';
const TRUE_OFFSET_MS = 5000;
const PROBES = 12;

const root = path.resolve(__dirname, '..');
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
};

function loadInlineClockSync() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const start = html.indexOf('const DRIFT_WINDOW');
  const end = html.indexOf('const clockSync = new ClockSync();');
  const source = html.slice(start, end);
  // eslint-disable-next-line no-new-func
  return new Function(`${source}\nreturn ClockSync;`)();
}

const connect = () => io(URL, { transports: ['websocket'], extraHeaders: { Origin: ORIGIN }, reconnection: false });

function once(socket, event, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeout);
    socket.once(event, (data) => { clearTimeout(timer); resolve(data); });
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const ClockSync = loadInlineClockSync();
  const clock = new ClockSync();

  const host = connect();
  const listener = connect();
  await Promise.all([once(host, 'connect'), once(listener, 'connect')]);

  host.emit('create-room');
  const { roomCode } = await once(host, 'room-created');
  listener.emit('join-room', { roomCode, userName: 'Listener' });
  await once(listener, 'user-joined');

  // Host answers probes with its own shifted clock, exactly like index.html does.
  const hostClock = () => performance.now() + TRUE_OFFSET_MS;
  let hostAnswered = 0;
  host.on('clock-sync', (data) => {
    if (!data || typeof data.fromId !== 'string') return;
    hostAnswered += 1;
    const t2 = hostClock();
    host.emit('clock-sync-reply', { targetId: data.fromId, nonce: data.nonce, t1: data.t1, t2, t3: hostClock() });
  });

  const pending = new Map();
  listener.on('clock-sync-reply', (data) => {
    const t1 = pending.get(data.nonce);
    if (t1 === undefined) return;
    pending.delete(data.nonce);
    clock.observe(t1, data.t2, data.t3, performance.now());
  });

  for (let i = 0; i < PROBES; i += 1) {
    const nonce = i + 1;
    const t1 = performance.now();
    pending.set(nonce, t1);
    listener.emit('clock-sync', { nonce, t1 });
    await delay(120);
  }
  await delay(300);

  check('host answered every probe', hostAnswered === PROBES, `${hostAnswered}/${PROBES}`);
  check('estimator reached readiness', clock.isReady() === true);

  const observed = clock.best ? clock.best.offsetMs : null;
  check('no probes left dangling', pending.size === 0, `${pending.size} pending`);
  check(
    'offset estimate is within 10 ms of the true offset',
    observed !== null && Math.abs(observed - TRUE_OFFSET_MS) < 10,
    `estimate ${observed === null ? 'n/a' : observed.toFixed(2)} ms vs true ${TRUE_OFFSET_MS} ms`
  );

  const rtt = clock.rttMs();
  check('measured RTT is plausible for loopback', rtt !== null && rtt >= 0 && rtt < 200, `${rtt} ms`);
  check('drift estimate is small on a stable clock', Math.abs(clock.driftPpm) < 100, `${clock.driftPpm.toFixed(0)} ppm`);

  // sync-report path: the listener publishes health, the host receives it
  const reportPromise = once(host, 'sync-report');
  listener.emit('sync-report', {
    measuredMs: rtt / 2 + 40,
    bufferMs: 40,
    driftPpm: clock.driftPpm
  });
  const report = await reportPromise;
  check('sync-report reaches the host with the measured value',
    report.fromId === listener.id && Math.abs(report.measuredMs - (rtt / 2 + 40)) < 0.001,
    `${report.measuredMs.toFixed(1)} ms`);

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  [host, listener].forEach((socket) => socket.close());
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('TEST ERROR:', err.message);
  process.exit(1);
});
