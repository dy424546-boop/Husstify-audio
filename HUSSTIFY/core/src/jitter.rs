//! Playout scheduling.
//!
//! A frame carries the moment the host produced it. The listener converts that
//! to its own clock and plays it at
//!
//! ```text
//! due = (frame_host_ms - offset) + buffer
//! ```
//!
//! `buffer` is learnt, not fixed: it grows when frames keep arriving late
//! (a congested radio) and shrinks after a long clean run, so a quiet LAN
//! settles near the floor while a bad link stays stable instead of stuttering.

/// Frames later than this are dropped: playing them would smear the mix.
pub const MAX_LATE_MS: f64 = 25.0;
/// Anything earlier than this is "not due yet" rather than "on time".
const EARLY_MARGIN_MS: f64 = 2.0;
/// Consecutive late/missing frames that justify a bigger buffer.
const STARVE_THRESHOLD: u32 = 3;
/// Consecutive on-time frames before the buffer is allowed to shrink.
const CLEAN_THRESHOLD: u32 = 200;
/// Multiplicative buffer growth on starvation.
const GROW_FACTOR: f64 = 1.25;
/// Additive buffer growth on starvation, milliseconds.
const GROW_STEP_MS: f64 = 5.0;
/// Multiplicative buffer decay on a clean run.
const SHRINK_FACTOR: f64 = 0.95;

/// What to do with a frame that just arrived.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Playout {
    /// Hold it; it becomes due in `wait_ms`.
    Wait {
        /// Milliseconds until the frame is due.
        wait_ms: f64,
    },
    /// Render it now.
    Play {
        /// The moment it was scheduled for, on the listener clock.
        due_ms: f64,
    },
    /// Too late to be useful — drop it.
    Late {
        /// How far past its due time it arrived.
        late_by_ms: f64,
        /// The moment it was scheduled for, on the listener clock.
        due_ms: f64,
    },
}

/// Adaptive jitter buffer + playout decisions.
#[derive(Debug, Clone)]
pub struct PlayoutScheduler {
    min_buffer_ms: f64,
    max_buffer_ms: f64,
    buffer_ms: f64,
    starved: u32,
    clean: u32,
    played: u64,
    dropped: u64,
}

impl Default for PlayoutScheduler {
    fn default() -> Self {
        Self::new(40.0, 60.0, 300.0)
    }
}

impl PlayoutScheduler {
    /// `start_buffer_ms` is clamped into `[min_buffer_ms, max_buffer_ms]`.
    pub fn new(min_buffer_ms: f64, start_buffer_ms: f64, max_buffer_ms: f64) -> Self {
        let min = min_buffer_ms.max(0.0);
        let max = max_buffer_ms.max(min);
        let buffer = if start_buffer_ms.is_finite() {
            start_buffer_ms.clamp(min, max)
        } else {
            min
        };
        Self {
            min_buffer_ms: min,
            max_buffer_ms: max,
            buffer_ms: buffer,
            starved: 0,
            clean: 0,
            played: 0,
            dropped: 0,
        }
    }

    /// Current buffer target, milliseconds.
    pub fn buffer_ms(&self) -> f64 {
        self.buffer_ms
    }

    /// Frames rendered so far.
    pub fn played(&self) -> u64 {
        self.played
    }

    /// Frames dropped so far.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// The listener-clock moment this frame should be rendered.
    pub fn due_ms(&self, frame_host_ms: f64, offset_ms: f64) -> f64 {
        frame_host_ms - offset_ms + self.buffer_ms
    }

    /// Decide what to do with a frame that arrived at `now_listener_ms`.
    pub fn decide(&self, frame_host_ms: f64, now_listener_ms: f64, offset_ms: f64) -> Playout {
        let due = self.due_ms(frame_host_ms, offset_ms);
        let delta = due - now_listener_ms;
        if delta > EARLY_MARGIN_MS {
            Playout::Wait { wait_ms: delta }
        } else if delta >= -MAX_LATE_MS {
            Playout::Play { due_ms: due }
        } else {
            Playout::Late {
                late_by_ms: -delta,
                due_ms: due,
            }
        }
    }

    /// Record that a frame was rendered on time.
    pub fn on_played(&mut self) {
        self.played += 1;
        self.clean += 1;
        self.starved = 0;
        if self.clean >= CLEAN_THRESHOLD && self.buffer_ms > self.min_buffer_ms {
            self.buffer_ms = (self.buffer_ms * SHRINK_FACTOR).max(self.min_buffer_ms);
            self.clean = 0;
        }
    }

    /// Record a late frame or a detected sequence gap.
    pub fn on_starved(&mut self) {
        self.starved += 1;
        self.clean = 0;
        if self.starved >= STARVE_THRESHOLD && self.buffer_ms < self.max_buffer_ms {
            self.buffer_ms = ((self.buffer_ms * GROW_FACTOR) + GROW_STEP_MS).min(self.max_buffer_ms);
            self.starved = 0;
        }
    }

    /// Record a dropped frame (counts as starvation).
    pub fn on_dropped(&mut self) {
        self.dropped += 1;
        self.on_starved();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approx(actual: f64, expected: f64) -> bool {
        (actual - expected).abs() < 1e-9
    }

    #[test]
    fn waits_while_early() {
        let scheduler = PlayoutScheduler::default();
        match scheduler.decide(1000.0, 1000.0, 0.0) {
            Playout::Wait { wait_ms } => assert!(approx(wait_ms, 60.0)),
            other => panic!("expected Wait, got {other:?}"),
        }
    }

    #[test]
    fn plays_when_due() {
        let scheduler = PlayoutScheduler::default();
        assert!(matches!(
            scheduler.decide(1000.0, 1060.0, 0.0),
            Playout::Play { .. }
        ));
    }

    #[test]
    fn drops_beyond_max_lateness() {
        let scheduler = PlayoutScheduler::default();
        match scheduler.decide(1000.0, 1090.0, 0.0) {
            Playout::Late { late_by_ms, .. } => {
                assert!(approx(late_by_ms, 30.0), "late_by_ms = {late_by_ms}");
            }
            other => panic!("expected Late, got {other:?}"),
        }
    }

    #[test]
    fn due_accounts_for_offset_and_buffer() {
        let scheduler = PlayoutScheduler::default();
        assert!(approx(scheduler.due_ms(1000.0, 250.0), 810.0));
    }

    #[test]
    fn buffer_grows_on_starvation() {
        let mut scheduler = PlayoutScheduler::default();
        scheduler.on_starved();
        scheduler.on_starved();
        scheduler.on_starved();
        assert!(approx(scheduler.buffer_ms(), 80.0), "buffer = {}", scheduler.buffer_ms());
    }

    #[test]
    fn buffer_shrinks_after_a_clean_run() {
        let mut scheduler = PlayoutScheduler::new(40.0, 100.0, 300.0);
        for _ in 0..200 {
            scheduler.on_played();
        }
        assert!((scheduler.buffer_ms() - 95.0).abs() < 1e-6, "buffer = {}", scheduler.buffer_ms());
    }

    #[test]
    fn buffer_is_capped() {
        let mut scheduler = PlayoutScheduler::new(40.0, 60.0, 300.0);
        for _ in 0..400 {
            scheduler.on_starved();
        }
        assert_eq!(scheduler.buffer_ms(), 300.0);
    }

    #[test]
    fn buffer_is_floored() {
        let mut scheduler = PlayoutScheduler::new(40.0, 60.0, 300.0);
        for _ in 0..5000 {
            scheduler.on_played();
        }
        assert_eq!(scheduler.buffer_ms(), 40.0);
    }

    #[test]
    fn counts_played_and_dropped() {
        let mut scheduler = PlayoutScheduler::default();
        scheduler.on_played();
        scheduler.on_played();
        scheduler.on_dropped();
        assert_eq!(scheduler.played(), 2);
        assert_eq!(scheduler.dropped(), 1);
    }

    #[test]
    fn start_buffer_is_clamped() {
        let low = PlayoutScheduler::new(40.0, 10.0, 300.0);
        assert_eq!(low.buffer_ms(), 40.0);
        let high = PlayoutScheduler::new(40.0, 9000.0, 300.0);
        assert_eq!(high.buffer_ms(), 300.0);
    }
}
