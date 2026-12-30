//! Husstify shared media core.
//!
//! This crate holds the platform-neutral half of the native apps: the pieces
//! that must behave *identically* on Android and on Windows/macOS/Linux. OS
//! capture is intentionally kept out — it is the only part that differs per
//! platform, and it lives in the app crates.
//!
//! * [`clock`] — NTP-style offset estimation between a listener and the host.
//! * [`jitter`] — playout scheduling and adaptive buffer sizing.
//! * [`protocol`] — the 8-byte audio packet header.
//! * [`capture`] — the capture trait the platform backends implement.
//!
//! Everything here is dependency-free and unit-tested, so `cargo test` runs
//! offline. The reference implementation of the same maths lives in
//! `tools/sync-lab/algorithms.mjs`; change one, change the other.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

/// Capture backends and the source trait.
pub mod capture;
/// Clock offset estimation.
pub mod clock;
/// Playout scheduling.
pub mod jitter;
/// Wire framing.
pub mod protocol;

pub use capture::{AudioSource, NullSource};
pub use clock::{ClockSync, SyncSample};
pub use jitter::{Playout, PlayoutScheduler};
pub use protocol::{decode_packet, encode_packet, seq_gap, AudioPacket, PacketError};

/// A 20 ms Opus frame at 48 kHz is the packetisation unit the scheduler assumes.
pub const FRAME_MS: f64 = 20.0;

/// Sample rate used end to end, so resampling happens once at capture.
pub const SAMPLE_RATE: u32 = 48_000;

/// Samples per frame per channel at [`SAMPLE_RATE`].
pub const SAMPLES_PER_FRAME: usize = (SAMPLE_RATE as f64 * FRAME_MS / 1000.0) as usize;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_math_is_consistent() {
        assert_eq!(SAMPLES_PER_FRAME, 960);
        assert_eq!((SAMPLES_PER_FRAME as f64 / SAMPLE_RATE as f64) * 1000.0, FRAME_MS);
    }
}
