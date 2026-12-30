# Desktop app (PC) — milestone M1

Target: the host side of a session on **Windows, macOS and Linux**, plus a
listener in the same window. This is the screen in
`images/ui-concepts/app-ui-desktop.png`.

## Stack

- **Tauri 2** shell (Rust) + a small React/TS frontend.
- `husstify-core` (this repo) for clock sync, playout scheduling and framing.
- One capture backend per OS, chosen at runtime.

## Project layout to create

```text
desktop/
├── src/                     # React UI: Session / Audio Sources / Devices / Sync
├── src-tauri/
│   ├── Cargo.toml           # husstify-core = { path = "../../core" }
│   ├── tauri.conf.json
│   └── src/
│       ├── main.rs          # window + commands
│       ├── capture/
│       │   ├── mod.rs       # picks a backend, exposes AudioSource impls
│       │   ├── wasapi.rs    # Windows: system + per-process loopback
│       │   ├── sck.rs       # macOS: ScreenCaptureKit audio
│       │   └── pulse.rs     # Linux: PulseAudio/PipeWire monitor source
│       └── session.rs       # clock probes, encoder loop, peer fan-out
└── package.json
```

## Capture backend per OS

| OS | System audio | Per-app | Crate / API | Permission needed |
| --- | --- | --- | --- | --- |
| Windows 10/11 | WASAPI loopback on the default render device | process loopback (build 20348+) | `wasapi` | none |
| macOS 13+ | ScreenCaptureKit audio | SCK content filter | `screencapturekit` | Screen Recording (TCC prompt) |
| Linux | PulseAudio/PipeWire `.monitor` source | virtual sink per app | `cpal` (or `pipewire-rs`) | none (PipeWire portal on Flatpak) |

Every backend must emit **48 kHz interleaved `f32`**, matching
`husstify_core::SAMPLE_RATE`. If a device only offers 44.1 kHz, resample at the
capture edge — never inside the playout path.

Implementation contract: `husstify_core::capture::AudioSource`. The core ships
`NullSource` so the whole pipeline can be exercised before any backend works.

## Minimal Cargo.toml

```toml
[package]
name = "husstify-desktop"
version = "0.1.0"
edition = "2021"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
husstify-core = { path = "../../core" }
serde = { version = "1", features = ["derive"] }
serde_json = "1"

[target.'cfg(windows)'.dependencies]
wasapi = "0.19"

[target.'cfg(target_os = "macos")'.dependencies]
screencapturekit = "0.3"

[target.'cfg(target_os = "linux")'.dependencies]
cpal = "0.15"
```

## Session loop (the part that must be right)

```text
capture thread ──48 kHz f32──▶ ring buffer
                                    │
                              encoder loop (20 ms)
                                    │  husstify_core::encode_packet(seq, host_ms, opus)
                                    ▼
                            peer fan-out (WebRTC data/audio track)
```

Rules that keep sync honest:

1. **One clock.** `host_ms` comes from a monotonic `Instant` started when the
   session begins. Never `SystemTime` — it can jump.
2. **Timestamp at capture, not at send.** The packet's `host_ms` is the moment
   the first sample of the frame was captured, otherwise scheduling inherits
   encoder latency.
3. **Never block the audio callback.** The capture callback only moves samples
   into a lock-free ring buffer.
4. **The encoder loop is the only place that reads `buffer_ms()`** and it must
   not resize buffers mid-frame.

## Listener side (same window)

Use `husstify_core::ClockSync` on the control-plane probes
(`clock-sync` / `clock-sync-reply`), then `PlayoutScheduler::decide()` per frame
and feed a low-latency output stream. Report health back with `sync-report` so
the host can show the `12 ms` badges from the design.

## Definition of done for M1

- [ ] `cargo tauri dev` shows the Session screen and lists real devices.
- [ ] Windows/macOS/Linux each capture system audio into the encoder.
- [ ] A second machine on the LAN hears it with p95 latency < 60 ms.
- [ ] Two listeners stay within 20 ms of each other (chirp test).
- [ ] `sync-report` values match what the Devices list displays.
