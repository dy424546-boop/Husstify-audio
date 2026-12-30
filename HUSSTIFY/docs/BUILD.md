# Build & Verify

Three independent pieces, each verifiable on its own. Nothing here needs a
network connection except the first `npm install`.

## 1. Web app (works today)

```bash
cd HUSSTIFY
npm install
npm start                 # http://localhost:3000
```

## 2. Control plane (Node, no Rust required)

Starts a throwaway server on port 3998 and exercises the events the native apps
depend on: clock sync, sync reports, transport selection, and the authorisation
rules that stop a listener from impersonating the host.

```bash
cd HUSSTIFY
npm install socket.io-client --no-save

# 1. authorisation + relay rules for the native control plane
PORT=3998 node server.js &
NODE_PATH=./node_modules node test/control-plane.test.js   # 10/10

# 2. the ClockSync class shipped inside index.html, byte-compared
#    against the reference implementation over 5000 random probes
node test/clock-sync.test.js                               # 7/7

# 3. real probe/reply round trips through the server, with a clock
#    deliberately shifted by 5000 ms
PORT=3997 node server.js &
NODE_PATH=./node_modules node test/sync-e2e.test.js        # 7/7
```

Expected numbers from the last run: offset estimate **5000.23 ms** against a
true 5000 ms, loopback RTT **1.5 ms**, drift correctly reported as `0 ppm`
below the 15 s baseline.

## 3. Shared core (Rust, no network required)

`core/` has **zero dependencies**, so it builds and tests offline:

```bash
cd HUSSTIFY/core
cargo test          # 30+ assertions across clock/jitter/protocol/capture
cargo clippy --all-targets
```

If `cargo` is not installed: <https://rustup.rs>.

### Cross-checking against the JS reference

The timing maths exists twice on purpose — once in Rust (production) and once in
JavaScript (the lab, which runs anywhere):

```bash
cd HUSSTIFY
npm run sync-lab     # node tools/sync-lab/sim.mjs
```

Expected tail:

```
cross-device spread   p50 7.0 ms · p95 11.7 ms · max 12.5 ms over 2922 shared frames
target: p95 under 20 ms on LAN → MET
ALL ALGORITHM CHECKS PASSED
```

If you change `core/src/clock.rs` or `core/src/jitter.rs`, change
`tools/sync-lab/algorithms.mjs` in the same commit and re-run both. The lab is
also the tuning harness: `node tools/sync-lab/sim.mjs --verbose`.

The same maths now exists a **third** time, inlined in `index.html` (the browser
needs it without a bundler). `test/clock-sync.test.js` extracts that class from
the HTML and asserts it agrees with `tools/sync-lab/algorithms.mjs` on every
input — so a change in one copy fails CI instead of silently desynchronising
browser listeners from native apps.

### Drift needs a baseline

`drift_ppm` returns `0` until the probe history spans 15 s. Over a 1.4 s window,
0.3 ms of jitter is indistinguishable from a 200 ppm crystal error — the e2e test
caught exactly that before the guard existed.

## 4. Desktop app (Tauri) — next milestone

```bash
cargo install tauri-cli --version "^2"
cd desktop
cargo tauri dev
```

See `desktop/README.md` for the capture backend per OS and the exact Tauri
project layout.

## 5. Android app — milestone after that

See `android/README.md`. Requires Android Studio + NDK (the core is built with
`cargo-ndk`).

## Environment notes

- **No Rust toolchain and no crates.io access** in the sandbox where the core
  was authored, which is exactly why the algorithms are dependency-free and
  mirrored in JavaScript: the maths was verified before the Rust existed.
- The Rust files have been syntax-reviewed but not compiled. Run `cargo test`
  before trusting them — if the compiler disagrees with a test, the test wins.
- `HUSSTIFY/test/` and `HUSSTIFY/tools/` are development-only and excluded from
  the static Vercel build (`scripts/build-static.js` only copies `index.html`
  and `images/`).
