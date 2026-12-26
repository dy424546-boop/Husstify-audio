# Husstify

Real-time device audio sharing with 8-character room codes, live room chat, and admin playback controls built with Express, Socket.IO, and Tailwind CSS.

## Features

- **Private 8-character rooms** generated with Node's CSPRNG (`crypto.randomInt`)
- **Live room chat & device list** rendered with safe DOM APIs (`textContent`)
- **Admin playback controls** (`Play` / `Stop`) and exclusive admin transfer
- **Automatic cleanup** on leave or disconnect (empty rooms removed, admin auto-reassigned)
- **Built-in security hardening**: origin-restricted Socket.IO/CORS, HTTP security headers, per-socket rate limits, input validation, and redacted `/api/rooms` aggregate metrics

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
└── images/                # Local hero, feature, playlist, artist & spotlight images
```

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

Open [http://localhost:3000](http://localhost:3000). On `localhost`/`127.0.0.1`, the client automatically connects to the same-origin Socket.IO server in `server.js`.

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
