/* Control-plane integration checks for the native apps (clock sync, sync report, transport) */
const { io } = require('socket.io-client');

const URL = 'http://127.0.0.1:3998';
const ORIGIN = 'http://127.0.0.1:3998';

const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`);
}

const connect = () => io(URL, { transports: ['websocket'], extraHeaders: { Origin: ORIGIN }, reconnection: false });

function once(socket, event, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeout);
    socket.once(event, (data) => { clearTimeout(timer); resolve(data); });
  });
}

const expectSilence = async (socket, event, ms = 300) => {
  let fired = false;
  const handler = () => { fired = true; };
  socket.on(event, handler);
  await new Promise((r) => setTimeout(r, ms));
  socket.off(event, handler);
  return !fired;
};

(async () => {
  const host = connect();
  const listener = connect();
  await Promise.all([once(host, 'connect'), once(listener, 'connect')]);

  host.emit('create-room');
  const { roomCode } = await once(host, 'room-created');
  listener.emit('join-room', { roomCode, userName: 'Phone' });
  await once(listener, 'user-joined');

  // 1. clock-sync probe listener -> host
  const probePromise = once(host, 'clock-sync');
  const t1 = 1000;
  listener.emit('clock-sync', { nonce: 7, t1 });
  const probe = await probePromise;
  check('clock-sync reaches host', probe.nonce === 7 && probe.t1 === t1 && probe.fromId === listener.id);

  // 2. reply host -> listener routed to the exact target
  const replyPromise = once(listener, 'clock-sync-reply');
  host.emit('clock-sync-reply', { targetId: listener.id, nonce: 7, t1, t2: 1050, t3: 1051 });
  const reply = await replyPromise;
  check('clock-sync-reply reaches listener', reply.nonce === 7 && reply.t2 === 1050 && reply.t3 === 1051 && reply.fromId === host.id);

  // 3. listener cannot forge a reply to another listener
  const third = connect();
  await once(third, 'connect');
  third.emit('join-room', { roomCode, userName: 'Third' });
  await once(third, 'user-joined');
  listener.emit('clock-sync-reply', { targetId: third.id, nonce: 1, t1: 1, t2: 2, t3: 3 });
  check('non-host cannot send clock replies', await expectSilence(third, 'clock-sync-reply'));

  // 4. malformed payloads are rejected
  listener.emit('clock-sync', { nonce: 'x', t1: null });
  check('invalid clock-sync ignored', await expectSilence(host, 'clock-sync'));

  // 5. sync-report routed to host only
  const reportPromise = once(host, 'sync-report');
  listener.emit('sync-report', { measuredMs: 18.4, bufferMs: 60, driftPpm: -12 });
  const report = await reportPromise;
  check('sync-report reaches host', Math.round(report.measuredMs) === 18 && report.bufferMs === 60 && report.driftPpm === -12);

  // 6. absurd / out-of-range reports rejected
  listener.emit('sync-report', { measuredMs: 999999, bufferMs: 60 });
  check('out-of-range sync-report ignored', await expectSilence(host, 'sync-report'));

  // 7. transport-select broadcast and validation
  const transportPromise = once(third, 'transport-select');
  host.emit('transport-select', { mode: 'relay' });
  const transport = await transportPromise;
  check('transport-select broadcast', transport.mode === 'relay');

  const p2pPromise = once(third, 'transport-select');
  host.emit('transport-select', { mode: 'p2p' });
  const p2p = await p2pPromise;
  check('p2p transport accepted', p2p.mode === 'p2p');

  host.emit('transport-select', { mode: 'carrier-pigeon' });
  check('invalid transport rejected', await expectSilence(third, 'transport-select'));

  listener.emit('transport-select', { mode: 'lan' });
  check('non-host cannot set transport', await expectSilence(third, 'transport-select'));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  [host, listener, third].forEach((s) => s.close());
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error('TEST ERROR:', err.message);
  process.exit(1);
});
