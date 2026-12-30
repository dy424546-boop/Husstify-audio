//! The capture interface the platform backends implement.
//!
//! Capture is the only genuinely platform-specific part of Husstify, so the
//! core keeps it behind a trait and ships a silent [`NullSource`] that lets the
//! whole pipeline (sync → scheduler → packets) run and be tested anywhere.
//!
//! # Backend map
//!
//! | Target | System loopback | Per-app | Library |
//! | --- | --- | --- | --- |
//! | Windows 10/11 | WASAPI loopback | process loopback (build 20348+) | `wasapi` |
//! | macOS 13+ | ScreenCaptureKit audio | SCK content filter | `screencapturekit` |
//! | Linux | PulseAudio/PipeWire monitor source | per-app virtual sink | `cpal`, `pipewire` |
//! | Android 10+ | `AudioPlaybackCapture` | `AudioPlaybackCaptureConfiguration.addMatchingUsage` | platform API |
//!
//! Every backend must produce **48 kHz interleaved `f32`** — either by opening
//! the device at that rate (preferred, avoids resampling) or by resampling at
//! the capture edge, never in the playout path.

/// Where audio comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureKind {
    /// Everything the machine is currently playing.
    SystemLoopback,
    /// A single application's output.
    Application,
    /// The microphone.
    Microphone,
    /// A file the user picked.
    File,
}

impl CaptureKind {
    /// Human label used by the UI source picker.
    pub fn label(self) -> &'static str {
        match self {
            CaptureKind::SystemLoopback => "System",
            CaptureKind::Application => "App",
            CaptureKind::Microphone => "Microphone",
            CaptureKind::File => "File",
        }
    }

    /// Whether this source can work on `platform`.
    ///
    /// Used to grey out the source cards the way the UI concept shows them,
    /// instead of letting the user pick something the OS will refuse.
    pub fn supported_on(self, platform: Platform) -> bool {
        match platform {
            Platform::Windows | Platform::Linux => true,
            // macOS needs ScreenCaptureKit + Screen Recording permission.
            Platform::MacOs => true,
            // Android 10 (API 29) added AudioPlaybackCapture.
            Platform::Android => true,
            // Unknown host: never promise system capture.
            Platform::Unknown => matches!(self, CaptureKind::Microphone | CaptureKind::File),
        }
    }
}

/// The host platform, resolved at compile time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    /// Windows.
    Windows,
    /// macOS.
    MacOs,
    /// Linux.
    Linux,
    /// Android.
    Android,
    /// Anything else.
    Unknown,
}

impl Platform {
    /// The platform this crate was compiled for.
    pub fn current() -> Self {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::MacOs
        } else if cfg!(target_os = "android") {
            Platform::Android
        } else if cfg!(target_os = "linux") {
            Platform::Linux
        } else {
            Platform::Unknown
        }
    }
}

/// A running capture that the encoder pulls frames from.
pub trait AudioSource: Send {
    /// Sample rate the source produces. Must be 48 000 for a backend to be
    /// considered production-ready.
    fn sample_rate(&self) -> u32;

    /// Interleaved channel count.
    fn channels(&self) -> u16;

    /// Short description shown in the UI ("Chrome — loopback", "Pixel mic").
    fn description(&self) -> String;

    /// Fill `out` with interleaved `f32` samples and return the number of
    /// *frames* written (`out.len() / channels` at most). Implementations must
    /// never block; a short read is a normal outcome and the caller pads.
    fn read(&mut self, out: &mut [f32]) -> usize;

    /// False once the OS revoked capture (device removed, permission withdrawn).
    fn is_active(&self) -> bool {
        true
    }
}

/// A silent source: lets the pipeline run end to end without a device.
#[derive(Debug, Clone)]
pub struct NullSource {
    sample_rate: u32,
    channels: u16,
}

impl Default for NullSource {
    fn default() -> Self {
        Self {
            sample_rate: crate::SAMPLE_RATE,
            channels: 2,
        }
    }
}

impl NullSource {
    /// Create a silent source with an explicit format.
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        Self {
            sample_rate,
            channels: channels.max(1),
        }
    }
}

impl AudioSource for NullSource {
    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn channels(&self) -> u16 {
        self.channels
    }

    fn description(&self) -> String {
        "silent source".to_string()
    }

    fn read(&mut self, out: &mut [f32]) -> usize {
        for sample in out.iter_mut() {
            *sample = 0.0;
        }
        out.len() / self.channels as usize
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_platform_is_known_on_desktop_ci() {
        // Linux/Windows/macOS runners must resolve, never Unknown.
        assert_ne!(Platform::current(), Platform::Unknown);
    }

    #[test]
    fn file_and_mic_work_everywhere() {
        for platform in [
            Platform::Windows,
            Platform::MacOs,
            Platform::Linux,
            Platform::Android,
            Platform::Unknown,
        ] {
            assert!(CaptureKind::File.supported_on(platform));
            assert!(CaptureKind::Microphone.supported_on(platform));
        }
    }

    #[test]
    fn system_capture_is_never_promised_on_unknown_hosts() {
        assert!(!CaptureKind::SystemLoopback.supported_on(Platform::Unknown));
        assert!(!CaptureKind::Application.supported_on(Platform::Unknown));
        assert!(CaptureKind::SystemLoopback.supported_on(Platform::Android));
        assert!(CaptureKind::SystemLoopback.supported_on(Platform::Windows));
    }

    #[test]
    fn labels_match_the_ui_copy() {
        assert_eq!(CaptureKind::SystemLoopback.label(), "System");
        assert_eq!(CaptureKind::Application.label(), "App");
        assert_eq!(CaptureKind::Microphone.label(), "Microphone");
        assert_eq!(CaptureKind::File.label(), "File");
    }

    #[test]
    fn null_source_produces_silence_and_full_frames() {
        let mut source = NullSource::default();
        let mut buffer = [1.0f32; 960 * 2];
        let frames = source.read(&mut buffer);
        assert_eq!(frames, 960);
        assert!(buffer.iter().all(|sample| *sample == 0.0));
        assert_eq!(source.sample_rate(), 48_000);
        assert_eq!(source.channels(), 2);
        assert!(source.is_active());
    }

    #[test]
    fn null_source_rejects_zero_channels() {
        let source = NullSource::new(48_000, 0);
        assert_eq!(source.channels(), 1);
    }
}
