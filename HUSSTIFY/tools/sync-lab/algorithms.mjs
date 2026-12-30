#!/usr/bin/env node
/**
 * Husstify sync lab — reference implementation of the algorithms that ship in
 * core/src/*.rs (clock.rs, jitter.rs, protocol.rs).
 *
 * Purpose:
 *   1. Prove the maths before the Rust exists (no Rust toolchain in CI images
 *      and crates.io is not always reachable).
 *   2. Serve as a tuning harness: `node tools/sync-lab/sim.mjs --verbose`.
 *
 * The Rust code is a line-by-line transliteration of these functions. If you
 * change one, change the other and re-run `npm run sync-lab`.
 */

// ---------------------------------------------------------------- protocol.rs
export const MAGIC = 0xa5;
export const VERSION = 0x01;
export const HEADER_LEN = 8;
export const MAX_PAYLOAD = 1500;

export function encodePacket(seq, hostMs, payload) {
  if (payload.length > MAX_PAYLOAD) throw new Error('payload too large');
  const buf = Buffer.alloc(HEADER_LEN + payload.length);
  buf.writeUInt8(MAGIC, 0);
  buf.writeUInt8(VERSION, 1);
  buf.writeUInt16BE(seq & 0xffff, 2);
  buf.writeUInt32BE(hostMs >>> 0, 4);
  payload.copy(buf, HEADER_LEN);
  return buf;
}

export function decodePacket(buf) {
  if (buf.length < HEADER_LEN) return null;
  if (buf.readUInt8(0) !== MAGIC) return null;
  if (buf.readUInt8(1) !== VERSION) return null;
  const seq = buf.readUInt16BE(2);
  const hostMs = buf.readUInt32BE(4);
  return { seq, hostMs, payload: buf.subarray(HEADER_LEN) };
}

/** 16-bit sequence gap, tolerant of wraparound. */
export function seqGap(prev, next) {
  return (next - prev) & 0xffff;
}

// ------------------------------------------------------------------- clock.rs
export const MAX_RTT_MS = 5000;
export const MAX_OFFSET_MS = 3_600_000;

export const DRIFT_WINDOW = 64;      // ~32 s of probes at 2 Hz
export const DRIFT_OUTLIER = 1.5;    // only samples this close to the best RTT feed the fit
export const MAX_DRIFT_PPM = 500;
export const MIN_DRIFT_SPAN_MS = 15000;  // ppm is meaningless below this baseline

export class ClockSync {
  constructor(window = DRIFT_WINDOW) {
    this.window = Math.max(2, window);
    this.samples = [];
    this.best = null;
  }

  observe(t1, t2, t3, t4) {
    if (![t1, t2, t3, t4].every(Number.isFinite)) return null;
    const rtt = t4 - t1 - (t3 - t2);
    const offset = (t2 - t1 + (t3 - t4)) / 2;
    if (rtt < 0 || rtt > MAX_RTT_MS) return null;
    if (Math.abs(offset) > MAX_OFFSET_MS) return null;

    const sample = { rttMs: rtt, offsetMs: offset, atMs: t4 };
    if (this.samples.length === this.window) this.samples.shift();
    this.samples.push(sample);

    // The cleanest round trip wins. A tolerance band lets a genuinely drifting
    // clock replace a stale "best" instead of locking onto it forever.
    const take = this.best === null || rtt <= this.best.rttMs * 1.35;
    if (take) this.best = sample;
    return sample;
  }

  /**
   * Least-squares slope of offset vs listener time over the clean samples.
   * Fitting beats comparing two adjacent probes: adjacent probes differ by
   * network jitter, which swamps a real 50 ppm crystal.
   */
  get driftPpm() {
    if (!this.best || this.samples.length < 4) return 0;
    const ceiling = this.best.rttMs * DRIFT_OUTLIER;
    const usable = this.samples.filter((s) => s.rttMs <= ceiling);
    if (usable.length < 4) return 0;
    // Over a couple of seconds, sub-millisecond jitter looks exactly like drift.
    // Require a real baseline before claiming a crystal is off.
    if (usable[usable.length - 1].atMs - usable[0].atMs < MIN_DRIFT_SPAN_MS) return 0;

    const n = usable.length;
    let meanT = 0;
    let meanO = 0;
    for (const s of usable) { meanT += s.atMs; meanO += s.offsetMs; }
    meanT /= n;
    meanO /= n;

    let num = 0;
    let den = 0;
    for (const s of usable) {
      const dt = s.atMs - meanT;
      num += dt * (s.offsetMs - meanO);
      den += dt * dt;
    }
    if (den < 1) return 0;
    const ppm = (num / den) * 1e6;
    return Math.max(-MAX_DRIFT_PPM, Math.min(MAX_DRIFT_PPM, ppm));
  }

  rawOffsetMs() {
    return this.best ? this.best.offsetMs : null;
  }

  rttMs() {
    return this.best ? this.best.rttMs : null;
  }

  projectedOffsetMs(nowListenerMs) {
    if (!this.best) return null;
    if (this.samples.length < 2 || Math.abs(this.driftPpm) < 1e-9) return this.best.offsetMs;
    const dt = Math.max(0, nowListenerMs - this.best.atMs);
    return this.best.offsetMs + this.driftPpm * 1e-6 * dt;
  }

  toListenerMs(hostMs, nowListenerMs) {
    const offset = this.projectedOffsetMs(nowListenerMs);
    return offset === null ? null : hostMs - offset;
  }

  toHostMs(listenerMs, nowListenerMs) {
    const offset = this.projectedOffsetMs(nowListenerMs);
    return offset === null ? null : listenerMs + offset;
  }

  isReady() {
    return this.samples.length >= 3 && this.best !== null;
  }
}

// ------------------------------------------------------------------ jitter.rs
export const MAX_LATE_MS = 25;

export class PlayoutScheduler {
  constructor({ minBufferMs = 40, startBufferMs = 60, maxBufferMs = 300 } = {}) {
    this.minBufferMs = minBufferMs;
    this.maxBufferMs = maxBufferMs;
    this.bufferMs = Math.min(Math.max(startBufferMs, minBufferMs), maxBufferMs);
    this.starved = 0;      // consecutive late / missing frames
    this.clean = 0;        // consecutive on-time frames
    this.played = 0;
    this.dropped = 0;
  }

  dueMs(frameHostMs, offsetMs) {
    return frameHostMs - offsetMs + this.bufferMs;
  }

  /** action: 'wait' | 'play' | 'late' */
  decide(frameHostMs, nowListenerMs, offsetMs) {
    const due = this.dueMs(frameHostMs, offsetMs);
    const delta = due - nowListenerMs;
    if (delta > 2) return { action: 'wait', waitMs: delta, dueMs: due };
    if (delta >= -MAX_LATE_MS) return { action: 'play', waitMs: 0, dueMs: due };
    return { action: 'late', waitMs: 0, dueMs: due, lateByMs: -delta };
  }

  /** Call after a frame was actually played. */
  onPlayed() {
    this.played += 1;
    this.clean += 1;
    this.starved = 0;
    if (this.clean >= 200 && this.bufferMs > this.minBufferMs) {
      this.bufferMs = Math.max(this.minBufferMs, this.bufferMs * 0.95);
      this.clean = 0;
    }
  }

  /** Call when a frame arrives too late or a sequence gap is detected. */
  onStarved() {
    this.starved += 1;
    this.clean = 0;
    if (this.starved >= 3 && this.bufferMs < this.maxBufferMs) {
      this.bufferMs = Math.min(this.maxBufferMs, this.bufferMs * 1.25 + 5);
      this.starved = 0;
    }
  }

  onDropped() {
    this.dropped += 1;
    this.onStarved();
  }
}
