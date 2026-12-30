//! NTP-style clock synchronisation between a listener and the room host.
//!
//! The host owns the session clock (`host_ms`). A listener measures the offset
//! between its own monotonic clock and the host clock, then schedules playout on
//! the host timeline so every device plays the same frame at the same instant.
//!
//! Probe exchange (classic NTP):
//!
//! ```text
//! listener                       host
//!   t1 ──── clock-sync ─────────▶ t2
//!                                  t3 ──── clock-sync-reply ────▶ t4
//!
//! rtt    = (t4 - t1) - (t3 - t2)
//! offset = ((t2 - t1) + (t3 - t4)) / 2      // add to listener time to get host time
//! ```
//!
//! `offset` assumes a symmetric path. An asymmetric link biases the estimate by
//! half the asymmetry (5 ms out / 15 ms back ⇒ 5 ms error), which is why the
//! cleanest round trip wins and the playout buffer absorbs the rest.

use std::collections::VecDeque;

/// Round trips slower than this are discarded (a stalled radio, not a path).
pub const MAX_RTT_MS: f64 = 5_000.0;
/// Offsets beyond an hour mean corrupted timestamps, not a skewed clock.
pub const MAX_OFFSET_MS: f64 = 3_600_000.0;
/// How many samples the drift fit keeps (64 probes ≈ 32 s at 2 Hz).
pub const DEFAULT_WINDOW: usize = 64;
/// Samples whose RTT is this close to the best one are trusted for the drift fit.
pub const DRIFT_OUTLIER: f64 = 1.5;
/// Largest believable crystal error, in parts per million.
pub const MAX_DRIFT_PPM: f64 = 500.0;
/// Minimum baseline before a drift estimate is meaningful, milliseconds.
///
/// Sub-millisecond network jitter over a two-second window looks exactly like
/// a 200 ppm crystal error. Only claim drift once the probes span this long.
pub const MIN_DRIFT_SPAN_MS: f64 = 15_000.0;
/// A new sample replaces the best one when its RTT is within this band.
const BEST_TOLERANCE: f64 = 1.35;

/// One completed probe round trip.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SyncSample {
    /// Round-trip time, milliseconds.
    pub rtt_ms: f64,
    /// Offset to add to a listener timestamp to obtain host time, milliseconds.
    pub offset_ms: f64,
    /// Listener-local time (`t4`) when the sample completed, milliseconds.
    pub at_ms: f64,
}

/// Running estimate of the listener↔host clock relationship.
#[derive(Debug)]
pub struct ClockSync {
    window: usize,
    samples: VecDeque<SyncSample>,
    best: Option<SyncSample>,
}

impl Default for ClockSync {
    fn default() -> Self {
        Self::new(DEFAULT_WINDOW)
    }
}

impl ClockSync {
    /// Create an estimator keeping the last `window` samples.
    pub fn new(window: usize) -> Self {
        Self {
            window: window.max(2),
            samples: VecDeque::with_capacity(window.max(2)),
            best: None,
        }
    }

    /// Feed one completed round trip.
    ///
    /// `t1`/`t4` come from the listener clock, `t2`/`t3` from the host clock.
    /// Returns the measured sample, or `None` when it is unusable.
    pub fn observe(&mut self, t1: f64, t2: f64, t3: f64, t4: f64) -> Option<SyncSample> {
        if ![t1, t2, t3, t4].iter().all(|value| value.is_finite()) {
            return None;
        }

        let rtt = t4 - t1 - (t3 - t2);
        let offset = ((t2 - t1) + (t3 - t4)) / 2.0;
        if rtt < 0.0 || rtt > MAX_RTT_MS {
            return None;
        }
        if offset.abs() > MAX_OFFSET_MS {
            return None;
        }

        let sample = SyncSample {
            rtt_ms: rtt,
            offset_ms: offset,
            at_ms: t4,
        };

        if self.samples.len() >= self.window {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);

        // The cleanest round trip wins. The tolerance band lets a genuinely
        // drifting clock replace a stale "best" instead of pinning it forever.
        let take = match self.best {
            None => true,
            Some(best) => rtt <= best.rtt_ms * BEST_TOLERANCE,
        };
        if take {
            self.best = Some(sample);
        }

        Some(sample)
    }

    /// The sample currently considered authoritative.
    pub fn best(&self) -> Option<SyncSample> {
        self.best
    }

    /// RTT of the authoritative sample, milliseconds.
    pub fn rtt_ms(&self) -> Option<f64> {
        self.best.map(|sample| sample.rtt_ms)
    }

    /// Unprojected offset of the authoritative sample, milliseconds.
    pub fn raw_offset_ms(&self) -> Option<f64> {
        self.best.map(|sample| sample.offset_ms)
    }

    /// Estimated crystal drift, parts per million (positive = listener runs slow).
    ///
    /// Least-squares slope of offset against listener time over the clean
    /// samples. Comparing two adjacent probes instead would measure network
    /// jitter, which is an order of magnitude larger than a real 50 ppm crystal.
    pub fn drift_ppm(&self) -> f64 {
        let best = match self.best {
            Some(best) => best,
            None => return 0.0,
        };
        if self.samples.len() < 4 {
            return 0.0;
        }

        let ceiling = best.rtt_ms * DRIFT_OUTLIER;
        let usable: Vec<SyncSample> = self
            .samples
            .iter()
            .copied()
            .filter(|sample| sample.rtt_ms <= ceiling)
            .collect();
        if usable.len() < 4 {
            return 0.0;
        }
        let span = usable[usable.len() - 1].at_ms - usable[0].at_ms;
        if span < MIN_DRIFT_SPAN_MS {
            return 0.0;
        }

        let n = usable.len() as f64;
        let mean_t = usable.iter().map(|sample| sample.at_ms).sum::<f64>() / n;
        let mean_o = usable.iter().map(|sample| sample.offset_ms).sum::<f64>() / n;

        let mut numerator = 0.0;
        let mut denominator = 0.0;
        for sample in &usable {
            let dt = sample.at_ms - mean_t;
            numerator += dt * (sample.offset_ms - mean_o);
            denominator += dt * dt;
        }
        if denominator < 1.0 {
            return 0.0;
        }

        ((numerator / denominator) * 1e6).clamp(-MAX_DRIFT_PPM, MAX_DRIFT_PPM)
    }

    /// Best offset projected to `now_listener_ms` using the drift estimate.
    pub fn projected_offset_ms(&self, now_listener_ms: f64) -> Option<f64> {
        let best = self.best?;
        let ppm = self.drift_ppm();
        if self.samples.len() < 2 || ppm.abs() < 1e-9 {
            return Some(best.offset_ms);
        }
        let dt = (now_listener_ms - best.at_ms).max(0.0);
        Some(best.offset_ms + ppm * 1e-6 * dt)
    }

    /// Convert a host timestamp into the listener clock.
    pub fn to_listener_ms(&self, host_ms: f64, now_listener_ms: f64) -> Option<f64> {
        Some(host_ms - self.projected_offset_ms(now_listener_ms)?)
    }

    /// Convert a listener timestamp into the host clock.
    pub fn to_host_ms(&self, listener_ms: f64, now_listener_ms: f64) -> Option<f64> {
        Some(listener_ms + self.projected_offset_ms(now_listener_ms)?)
    }

    /// True once enough probes have landed to trust the estimate.
    pub fn is_ready(&self) -> bool {
        self.samples.len() >= 3 && self.best.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(actual: f64, expected: f64) -> bool {
        (actual - expected).abs() < 1e-9
    }

    #[test]
    fn symmetric_path_measures_exact_offset() {
        // 10 ms each way, 1 ms host processing, host clock 250 ms ahead.
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        let sample = clock.observe(1000.0, 1260.0, 1261.0, 1021.0).unwrap();
        assert!(approx(sample.rtt_ms, 20.0));
        assert!(approx(sample.offset_ms, 250.0));
        assert!(approx(clock.to_listener_ms(1260.0, 1021.0).unwrap(), 1010.0));
    }

    #[test]
    fn asymmetric_path_biases_by_half_the_skew() {
        // 5 ms out, 15 ms back, no real clock difference.
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        let sample = clock.observe(1000.0, 1005.0, 1005.0, 1020.0).unwrap();
        assert!(approx(sample.offset_ms, -5.0));
    }

    #[test]
    fn keeps_the_cleanest_round_trip() {
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        clock.observe(0.0, 30.0, 30.0, 60.0); // rtt 60
        clock.observe(0.0, 5.0, 5.0, 10.0); //  rtt 10  <- cleanest
        let noisy = clock.observe(0.0, 100.0, 100.0, 200.0); // rtt 200, stored only

        assert!(noisy.is_some(), "noisy samples are recorded, not rejected");
        assert_eq!(clock.rtt_ms(), Some(10.0));
    }

    #[test]
    fn rejects_impossible_measurements() {
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        assert!(clock.observe(1000.0, 0.0, 0.0, 999.0).is_none(), "negative rtt");
        assert!(clock.observe(0.0, 1e7, 1e7, 0.0).is_none(), "implausible offset");
        assert!(clock.observe(0.0, f64::NAN, 1.0, 2.0).is_none(), "non-finite");
        assert!(clock.observe(0.0, f64::INFINITY, 1.0, 2.0).is_none(), "infinite");
        assert!(!clock.is_ready());
    }

    #[test]
    fn estimates_drift_with_a_least_squares_fit() {
        // Offset creeping 0.1 ms every 2 s is exactly 50 ppm.
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        let mut offset = 100.0;
        for i in 0..12 {
            let t4 = 5000.0 + i as f64 * 2000.0;
            clock.observe(t4 - 20.0, t4 + offset - 10.0, t4 + offset - 10.0, t4);
            offset += 0.1;
        }
        let ppm = clock.drift_ppm();
        assert!((ppm - 50.0).abs() < 2.0, "expected ~50 ppm, got {ppm}");
        assert!(clock.is_ready());
    }

    #[test]
    fn drift_needs_a_long_baseline() {
        // 1.2 s of probes cannot distinguish drift from jitter, so report none.
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        for i in 0..6 {
            let t4 = 1000.0 + i as f64 * 200.0;
            clock.observe(t4 - 10.0, t4 - 10.0, t4 - 10.0, t4);
        }
        assert_eq!(clock.drift_ppm(), 0.0);
    }

    #[test]
    fn projection_follows_drift() {
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        let mut offset = 100.0;
        for i in 0..12 {
            let t4 = 5000.0 + i as f64 * 2000.0;
            clock.observe(t4 - 20.0, t4 + offset - 10.0, t4 + offset - 10.0, t4);
            offset += 0.1;
        }
        let now = 5000.0 + 12.0 * 2000.0;
        let projected = clock.projected_offset_ms(now).unwrap();
        let raw = clock.raw_offset_ms().unwrap();
        assert!(projected > raw, "projection must extrapolate forward: {projected} vs {raw}");
    }

    #[test]
    fn window_is_bounded() {
        let mut clock = ClockSync::new(4);
        for i in 0..50 {
            let t = i as f64 * 100.0;
            clock.observe(t, t + 10.0, t + 10.0, t + 20.0);
        }
        assert_eq!(clock.samples.len(), 4);
    }

    #[test]
    fn not_ready_before_three_samples() {
        let mut clock = ClockSync::new(DEFAULT_WINDOW);
        clock.observe(0.0, 10.0, 10.0, 20.0);
        clock.observe(0.0, 10.0, 10.0, 20.0);
        assert!(!clock.is_ready());
        clock.observe(0.0, 10.0, 10.0, 20.0);
        assert!(clock.is_ready());
    }
}
