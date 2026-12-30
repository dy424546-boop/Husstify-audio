# Husstify

Real-time device audio sharing with 8-character room codes, live room chat, and admin playback controls built with Express, Socket.IO, and Tailwind CSS.

## Features

- **Private 8-character rooms** generated with Node's CSPRNG (`crypto.randomInt`)
- **Live room chat & device list** rendered with safe DOM APIs (`textContent`)
- **Admin playback controls** (`Play` / `Stop`) and exclusive admin transfer
- **Three audio sources, one WebRTC mix**: tab/system audio, local audio file, or microphone
- **Optional microphone overlay** so the admin can talk over the music, plus a local monitor toggle
- **Self-healing listeners**: dropped WebRTC sessions are re-negotiated automatically (`request-stream` relay)
- **Live latency & transport readout**: NTP-style clock probes between listener and host, jitter-buffer latency measured from `getStats()`, per-device badges, and LAN / P2P / relay detection from the selected ICE candidate pair
- **Playlist categories with real content**: six moods, each listing four actual tracks (linked per song) plus popular-playlist links — all search based, so no link ever rots
- **Live reload while self-hosting**: the landing page polls `/api/app-version` and refreshes when `index.html` changes (never mid-session)
- **Automatic cleanup** on leave or disconnect (empty rooms removed, admin auto-reassigned)
- **Built-in security hardening**: origin-restricted Socket.IO/CORS, HTTP security headers, per-socket rate limits, input validation, and redacted `/api/rooms` aggregate metrics

## Sharing the audio that is already playing

A web page **cannot** record what your device's speakers are outputting, and no browser
exposes an API for "device output". This is a platform rule, not a Husstify limitation.
Husstify therefore offers the sources a browser *is* allowed to capture:

| Source | Captures | Works in |
| --- | --- | --- |
| **Tab / System Audio** | A browser tab's audio (`Also share tab audio`), or the whole machine's output via `Entire Screen` + `Share system audio` | Chrome/Edge on Windows, ChromeOS, Linux (PipeWire). Chrome on macOS has **no** system audio |
| **Audio File** | A file you pick — streamed directly to the room at full quality | Every browser, no permission prompt |
| **Microphone** | Your mic | Every browser on a secure origin |

Practical guidance:

- Music already playing **in another browser tab** (YouTube, Spotify Web) → share that tab and tick
  *Also share tab audio*. Husstify never sends video, only the audio track.
- Music playing **in a native app** (Spotify desktop, VLC, a DAW, a game) → only whole-screen
  sharing with *Share system audio* can capture it, and only on Windows/ChromeOS/Linux.
  On macOS use **Audio File** instead.
- **Safari, iPhone, iPad and Android** cannot capture tab or screen audio at all — use
  **Audio File** or **Microphone`.
- All capture requires a **secure origin**: `https://` or `localhost`.
- Listeners must click **Enable Audio** once because of browser autoplay policies.

## Project Structure

```text
.
├── index.html             # Landing page + live room UI & Socket.IO client
├── server.js              # Express + Socket.IO backend server
├── package.json           # Dependencies and npm scripts
├── vercel.json            # Vercel static build, edge caching & security headers
├── .vercelignore          # Excludes backend/config files from Vercel uploads
├── render.yaml            # Render one-click backend blueprint
├── railway.json           # Railway backend deploy configuration
├── .env.example           # Environment variable template
├── scripts/
│   └── build-static.js    # Builds public/ and injects BACKEND_URL at deploy time
├── core/                  # Rust: clock sync, playout scheduling, packet framing
├── desktop/               # PC app (Tauri) — milestone M1
├── android/               # Android app (Kotlin) — milestone M2
├── docs/                  # Native app plan, UI concepts, build instructions
├── test/                  # Control-plane integration tests
├── tools/sync-lab/        # JS reference implementation + tuning harness
└── images/                # Hero/feature/playlist art + ui-concepts/
```

## Native apps (Android + PC)

The web app is limited to what a browser may capture. The native apps are not:
they can record **what is already playing** on the device — `AudioPlaybackCapture`
on Android 10+, WASAPI loopback on Windows, ScreenCaptureKit on macOS 13+,
PipeWire/PulseAudio monitor sources on Linux.

- Architecture, sync strategy and roadmap → [`docs/native-app-plan.md`](docs/native-app-plan.md)
- Build & verification commands → [`docs/BUILD.md`](docs/BUILD.md)
- UI concepts → [`images/ui-concepts/`](images/ui-concepts)

The `core/` crate is dependency-free, so `cargo test` works offline, and the same
algorithms are mirrored in `tools/sync-lab/` so the timing maths can be validated
anywhere: `npm run sync-lab`.

## Deploy to Vercel (Frontend)

1. Push this repository to GitHub/GitLab/Bitbucket and import it into Vercel.
2. Vercel automatically runs `node scripts/build-static.js`:
   - Copies **only** `index.html` and `images/` into `public/` (never exposes `server.js`, `package.json`, `scripts/`, or dotfiles).
   - Applies HTTP security headers (`HSTS`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `COOP`, `CORP`, baseline `CSP`) and edge caching on `/images/*`.

### Enable Live Rooms (Backend on Render or Railway)

Vercel serverless functions do not support persistent WebSocket/Socket.IO servers, so deploy `server.js` using the included config for **Render** (`render.yaml`) or **Railway** (`railway.json`):

1. Deploy this same repo as a Node.js web service on Render or Railway and set:
   ```env
   ALLOWED_ORIGINS=https://your-project.vercel.app
   ```
2. In **Vercel → Project Settings → Environment Variables**, add:
   ```env
   BACKEND_URL=https://your-backend.onrender.com
   ```
3. Redeploy on Vercel. `scripts/build-static.js` automatically injects `BACKEND_URL` into `public/index.html` — no manual code edits needed.

*(Without `BACKEND_URL`, the Vercel site runs safely in preview mode with zero broken `/socket.io/` polling requests.)*

## Run Locally (Full Stack)

Requires **Node.js 18+**.

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). `server.js` serves `index.html` with the
`socket-server-url` meta tag rewritten to its own origin, so a self-hosted instance always
connects to its own backend (a Vercel static build still uses the injected `BACKEND_URL`).

Audio sharing needs a secure origin: `http://localhost` is fine for local testing, but other
machines must reach the app over `https://` (or a reverse proxy with TLS) before the browser
will grant tab/screen/microphone capture.

For auto-reload during development:

```bash
npm run dev
```

## Environment Variables

See `.env.example`:

| Variable | Where | Default | Description |
| --- | --- | --- | --- |
| `PORT` | Backend | `3000` | Port for the HTTP and Socket.IO server |
| `ALLOWED_ORIGINS` | Backend | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated list of trusted frontend origins |
| `BACKEND_URL` | Vercel build | *(empty)* | Deployed backend URL injected into `public/index.html` at build time |

## Credits

- Playlist covers `album-workout-energy.jpg`, `album-indie-discoveries.jpg`, and `album-electronic-beats.jpg` are from [Unsplash](https://unsplash.com).
