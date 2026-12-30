# Husstify Native Apps — Design & Build Plan

Companion to the three UI concepts in `images/ui-concepts/`:

| Concept | File | Purpose |
| --- | --- | --- |
| Android session screen | `app-ui-android.png` | The phone that is *hosting* (sharing system audio) |
| Desktop app | `app-ui-desktop.png` | The PC host: source picker, device list, sync |
| Nearby discovery | `app-ui-nearby.png` | Host / Join choice, Wi-Fi + BT discovery, QR fallback |

Goal: the same Husstify room, but as native apps that can (a) capture **what is already playing**
on the device, and (b) play on many devices with **tight sync**, locally over Wi-Fi and over the
internet.

---

## 1. What the UI implies, technically

Every element in the mockups maps to a real subsystem. Nothing in the design is decorative:

| UI element | Backing subsystem |
| --- | --- |
| `Wi-Fi · Bluetooth · Internet` chips | Transport selector with automatic fallback: LAN P2P → internet relay |
| "Sharing system audio" / "This phone" | Android `MediaProjection` + `AudioPlaybackCapture` (API 29+) |
| Desktop `System / App / Microphone / File` | WASAPI loopback · per-process loopback · mic · file |
| Per-device `12 ms` badge | Measured playout latency = clock offset + jitter buffer + output buffer |
| Per-device volume slider | Per-listener gain applied to that listener's decoded stream |
| `Sync offset ± 0 ms` stepper | Manual trim on top of automatic clock sync (for slow Bluetooth speakers) |
| `Join with QR` / `Same Wi-Fi not required` | Room code + signed invite URL → TURN on the internet path |
| Radar + `Found · 2` | mDNS/DNS-SD on LAN, BLE advertisement for pairing, instant UDP probe for RTT |

## 2. The Bluetooth honesty section

A normal app **cannot** hand its audio mix to Bluetooth headphones or speakers — that is the OS's
A2DP / LE Audio stack, owned by the system. So Bluetooth plays three real, useful roles:

1. **Discovery + handshake.** Advertise the room over BLE so a phone finds the host without a
   shared Wi-Fi network (this is what the radar screen shows).
2. **Trust pairing.** Exchange the invite token over BLE, then move audio to Wi-Fi/internet.
3. **OS-level multi-output.** On Android 13+ with LE Audio, *Auracast* broadcast can play one
   stream to several earbuds — the app can trigger and explain it, but cannot implement it.

Audio itself always travels over IP (Wi-Fi Direct / LAN / internet). That is also what makes
sub-50 ms sync possible; Bluetooth has 100–300 ms of its own latency.

## 3. Capture matrix (what "share what's playing" really means)

| Platform | System-wide capture | Per-app capture | Notes |
| --- | --- | --- | --- |
| Windows 10/11 | ✅ WASAPI loopback | ✅ process loopback (build 20348+) | most reliable platform |
| macOS 13+ | ✅ via ScreenCaptureKit audio | ⚠️ per-app via SCK filters | needs Screen Recording permission |
| Linux | ✅ PulseAudio/PipeWire monitor | ⚠️ per-app virtual sink | PipeWire preferred |
| Android 10+ | ✅ `AudioPlaybackCapture` | ✅ per-app (opt-out possible) | needs `MediaProjection` + foreground service |
| Android < 10 | ❌ | ❌ | microphone/file only |

DRM-protected audio opts out at the OS level; a black/“silent” stream is a policy result, not a bug.

## 4. Architecture

```text
┌──────────── Android (Kotlin) ────────────┐      ┌──────────── PC (Tauri/Rust) ────────────┐
│  UI (Compose)                            │      │  UI (React)                              │
│  MediaProjection → AudioRecord ─┐        │      │  WASAPI/SCK capture ─┐                   │
│                                  ▼        │      │                      ▼                   │
│                        ┌──────────────────┴──────┴──────────────────────┐                 │
│                        │        husstify-core (Rust, shared)           │                 │
│                        │  resample → Opus 48 kHz → packetize           │                 │
│                        │  clock sync · jitter buffer · playout sched.  │                 │
│                        └──────────────────┬────────────────────────────┘                 │
└───────────────────────────────────────────┼───────────────────────────────────────────────┘
                                            │ WebRTC (webrtc-rs)
                    ┌───────────────────────┼───────────────────────┐
                    ▼                       ▼                       ▼
            LAN P2P (mDNS + UDP)     TURN relay (internet)      SFU (5+ listeners)
                    │                       │                       │
                    └───────── control plane: Socket.IO rooms ────────┘
                          (reuses server.js, adds 3 events)
```

**Why one shared Rust core:** capture → resample → Opus → jitter buffer → clocked playout is
identical on both platforms. Writing it once in Rust (JNI on Android, native module on PC) means
the sync behaviour cannot drift between platforms. Fallback if Rust is too much: GStreamer on
both, at the cost of a much heavier install.

**Why keep Socket.IO:** rooms, admin ownership, chat, transfer, rate limits and the new
`request-stream` recovery already exist and are tested. The native apps add:

| New event | Direction | Payload |
| --- | --- | --- |
| `transport-select` | host → room | `{ mode: 'lan' \| 'relay' \| 'sfu' }` |
| `clock-sync` | any → any | `{ t1, t2, t3 }` — NTP-style offset probe |
| `sync-report` | listener → host | `{ measuredMs, bufferMs, driftPpm }` |

## 5. Sync strategy (the part that makes it feel like one room)

1. **Offset estimate.** 8 NTP-style probes over the control plane → `offset = ((t2-t1)+(t3-t4))/2`.
   Keep the sample with the lowest RTT, refresh every 10 s.
2. **Playout scheduling.** The host timestamps each Opus frame on the shared clock. Listeners
   compute `playAt = frameTime + offset + bufferMs` and hand it to a low-latency output stream.
3. **Buffer adaptation.** `bufferMs` starts at 60 ms; shrink on clean delivery, grow on loss
   (never oscillate faster than once per 5 s).
4. **Calibration chirp.** One 200 ms chirp played on all devices; users nudge the `Sync offset`
   stepper until it is one sound. This absorbs unavoidable hardware output latency (TVs, soundbars).
5. **Acceptance target.** < 20 ms spread between devices on LAN, < 50 ms over the internet,
   drift < 5 ms over 30 minutes.

## 6. Roadmap

| Milestone | Deliverable | Exit criteria |
| --- | --- | --- |
| **M0** | Repo scaffold: `core/` (Rust), `android/` (Compose), `desktop/` (Tauri), protocol doc | `cargo test` + both shells boot to the mockup layout |
| **M1** | Desktop host captures system audio; one listener on LAN | Two machines, one tab, audio flowing < 200 ms |
| **M2** | Android listener app; then Android host with `AudioPlaybackCapture` | Phone can listen, then host Spotify/YouTube |
| **M3** | Clock sync + per-device volume + sync offset stepper | Chirp test lands < 20 ms spread |
| **M4** | Internet path: TURN + invite links + QR | Room works across two networks |
| **M5** | BLE discovery, Auracast helper, signing, store packaging | Installable builds on both platforms |

Each milestone is independently demoable — no long “nothing works yet” phase.

## 7. Screen specs

### Android — session (hosting) `app-ui-android.png`
- **Header**: room code (8 chars, same as the web app) + `Live` pill.
- **Transport chips**: Wi-Fi (active) / Bluetooth / Internet. Switching mid-session re-negotiates
  and shows a one-line reason (“LAN peer unreachable, moved to relay”).
- **Now playing card**: waveform + `MediaProjection` state + stop control.
- **Devices**: one row per listener with measured latency, local gain, connection dot. Long-press
  = mute/remove.
- **Sync offset**: fine trim for the whole room.
- **Bottom nav**: Sessions · Devices · Nearby · Settings.

### Desktop `app-ui-desktop.png`
- **Sidebar**: Session · Audio Sources · Devices · Sync · Settings, plus the host badge.
- **Audio Source**: 4-way segmented control; app list shows live level meters so the host can pick
  the right process.
- **Output level**: pre-encode meter with dB, so clipping is visible before it reaches listeners.
- **Devices**: latency + volume per device, same model as Android.
- **Invite**: QR + room code + “Copy invite link”.
- **Transport bar**: single share/stop control — the primary action stays one click.

### Android — nearby `app-ui-nearby.png`
- **Host / Join** choice at the top — the only branching decision in onboarding.
- **Radar**: mDNS + BLE scan results animated by discovery time and RTT.
- **Found list**: join in one tap, with the predicted latency shown *before* joining.
- **QR fallback**: for when there is no shared network at all.

## 8. Testing plan

- **Unit (Rust)**: resampler, Opus packet framing, clock-offset math against synthetic traces.
- **Bench**: `cargo bench` playout scheduler — no allocations in the audio callback, no drift.
- **Integration**: two CI runners + `netem` delay/jitter/loss profiles.
- **Field**: chirp-based sync measurement on real hardware (TV, soundbar, two phones).
- **Regression**: the existing Socket.IO suite (`request-stream`, admin transfer) must keep passing.
