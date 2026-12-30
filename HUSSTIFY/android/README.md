# Android app — milestone M2

Target: join and host from a phone. The hosting screen is
`images/ui-concepts/app-ui-android.png`; onboarding is
`images/ui-concepts/app-ui-nearby.png`.

Android is the only mobile platform where "share what's playing" is genuinely
possible, thanks to **AudioPlaybackCapture** (API 29 / Android 10).

## Capture: what the platform actually allows

| Requirement | Detail |
| --- | --- |
| API level | 29+ for `AudioPlaybackCapture`, 34+ recommended |
| Permission | `MediaProjection` consent dialog, obtained via `MediaProjectionManager.createScreenCaptureIntent()` |
| Manifest | `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PROJECTION`, `POST_NOTIFICATIONS` |
| Capture | `AudioRecord` with `AudioPlaybackCaptureConfiguration` |
| Opt-out | Apps can set `allowAudioPlaybackCapture=false` (most DRM players do) — expect silence from those |

```kotlin
val config = AudioPlaybackCaptureConfiguration.Builder(mediaProjection)
    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
    .addMatchingUsage(AudioAttributes.USAGE_GAME)
    .build()

val format = AudioFormat.Builder()
    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
    .setSampleRate(48_000)
    .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
    .build()

val record = AudioRecord.Builder()
    .setAudioFormat(format)
    .setBufferSizeInBytes(2 * 48_000 / 10 * 2)   // 100 ms, stereo, 16-bit
    .setAudioPlaybackCaptureConfig(config)
    .build()
```

A **foreground service** must own the `MediaProjection`: the OS revokes capture
when the process is backgrounded without one, which is the usual cause of
"it worked for 30 seconds and stopped".

## Structure

```text
android/
├── app/src/main/java/app/husstify/
│   ├── MainActivity.kt          # Host / Join choice (nearby screen)
│   ├── session/SessionScreen.kt # room code, transport chips, device list
│   ├── capture/PlaybackCapture.kt
│   ├── capture/CaptureService.kt   # foreground service
│   ├── net/SignalingClient.kt   # Socket.IO control plane
│   └── audio/Jni.kt             # husstify-core via JNI
└── core-jni/                    # cdylib wrapping husstify-core
```

## Building the core for Android

```bash
cargo install cargo-ndk
cd core
cargo ndk -t arm64-v8a -t armeabi-v7a -t x86_64 -o ../android/app/src/main/jniLibs build --release
```

`core-jni/` exposes exactly four functions — keep the JNI surface tiny:

```rust
#[no_mangle] pub extern "system" fn Java_app_husstify_audio_ClockSync_nativeObserve(...) -> f64
#[no_mangle] pub extern "system" fn Java_app_husstify_audio_ClockSync_nativeDriftPpm(...) -> f64
#[no_mangle] pub extern "system" fn Java_app_husstify_audio_Scheduler_nativeDecide(...) -> i32
#[no_mangle] pub extern "system" fn Java_app_husstify_audio_Scheduler_nativeBufferMs(...) -> f64
```

## Bluetooth and Wi-Fi, honestly

- **Wi-Fi**: real audio path. mDNS (`NsdManager`) discovers the host, then
  WebRTC carries the stream. Works with no internet if both are on one network.
- **Bluetooth**: pairing and discovery only (`BluetoothLeAdvertiser`,
  `BluetoothLeScanner`). A normal app cannot stream its own mix to BT
  headphones/speakers — that is the OS's A2DP/LE Audio stack. On Android 13+
  with LE Audio, offer an "Auracast" button that hands off to the system UI.

## Definition of done for M2

- [ ] Phone joins a room created in the web app and hears it.
- [ ] Phone hosts Spotify/YouTube audio; a desktop listener hears it.
- [ ] Capture survives screen-off via the foreground service for 30+ minutes.
- [ ] Latency badge stays within ±5 ms of the host's measurement.
- [ ] BT discovery finds the host within 3 s; audio then moves to Wi-Fi.
