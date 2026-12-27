# VideoSync

A lightweight, Dockerized watch-party web app that uses an **NTP four-timestamp clock sync** algorithm over WebSocket to keep a locally opened video file synchronized between a **Windows laptop** and an **iPad** (or any two browsers).

No video uploading, no accounts, no bloat:
- **Frontend**: React 19 + TypeScript + Vite (static bundle, zero UI libraries, zero external fonts/CDNs)
- **Backend**: Node.js 24 (`node:http` + built-in `node:sqlite`) with **only 1 runtime dependency (`ws`)**
- **Database**: SQLite (WAL mode) persisted in `/data/videosync.db`

## How It Works

1. Download the same video file onto both devices (MP4 with H.264 + AAC works best on iPad Safari).
2. Create a room on one device — you get a 6-character code and shareable link.
3. Open the link on the other device and select the local video file on each screen (nothing is uploaded).
4. Press **Play**, **Pause**, **-10s / +10s**, **scrub**, change **speed**, or tap **emojis** — both screens stay locked together:
   - On connect (and every 15s + tab wake), each device runs the 4-timestamp NTP algorithm (`t0, t1, t2, t3`) against the server's monotonic high-resolution clock to measure its clock offset and RTT.
   - Pressing **Play** schedules playback ~250ms in the future on the shared NTP clock so both devices start on the same moment.
   - While playing, a gentle drift correction loop checks every 450ms: tiny drift (`45–600ms`) is corrected smoothly with a subtle `playbackRate` nudge; larger drift (`>= 600ms`) hard-seeks to match.

## Run with Docker (Recommended)

```bash
docker compose up --build -d
```

Then open:
- On your Windows laptop: `http://localhost:3433`
- On your iPad (same Wi-Fi): `http://<your-laptop-lan-ip>:3433` (e.g. `http://192.168.1.34:3433`)
- Or over Tailscale: `http://<your-tailscale-ip>:3433`

> If your iPad can't reach port `3433`, allow inbound TCP port `3433` in Windows Defender Firewall (Private network).

To stop:

```bash
docker compose down
```

SQLite data is persisted in the `videosync_data` Docker volume.

## Limits, Security & Automatic Cleanup

- **No sign-up required**: Open the site, create a room, and share the link.
- **Max 4 viewers per room** (`MAX_ROOM_PEERS=4`): enforced server-side on WebSocket join; a reconnecting device with the same fingerprint reclaims its own slot.
- **Device fingerprinting & IP rate limiting** (in-memory, hashed keys, behind proxy support via `TRUST_PROXY=true`):
  - HTTP API: `120 req/min` per IP (`POST /api/rooms`: `12 / 10 min` per IP & `6 / 10 min` per device; `GET /api/rooms/:code`: `40 / min`; `DELETE`: `20 / 10 min`).
  - WebSockets: max `16` concurrent sockets per IP (`MAX_WS_PER_IP=16`), `30` new connections/min per IP, plus per-message rate limits for controls, NTP pings, status, and reactions.
- **Automatic cleanup** runs on startup and every 10 minutes (skipping any room with active peers connected):
  - **Rooms**: deleted if inactive/unused for **2 days** (`ROOM_TTL_HOURS=48`). Joining, playing, pausing, seeking, changing speed, updating video info, or reacting refreshes the room's activity timestamp.
  - **Reactions**: deleted after **2 hours** (`REACTION_TTL_HOURS=2`).

## Run Locally (Without Docker)

Requires Node.js 24+.

```bash
npm run install:all
npm run build
npm start
```

For development with hot reload:

```bash
# Terminal 1
npm run dev:server

# Terminal 2
npm run dev:client
```

## Keyboard Shortcuts (Laptop)

| Key | Action |
| --- | --- |
| `Space` / `K` | Play / Pause |
| `←` / `J` | Back 10 seconds |
| `→` / `L` | Forward 10 seconds |
| `M` | Mute / Unmute (local only) |
| `F` | Fullscreen |
| `1`–`9` | Send emoji reaction |

## iPhone & iPad Tips (Including `.mkv`)

- **`.mp4` (H.264 + AAC)** uses native hardware `<video>` playback everywhere (including plain HTTP on local Wi-Fi).
- **`.mkv`, `.avi`, HEVC, AC-3, E-AC-3, DTS, and embedded subtitles** are played locally via lazy-loaded **[Movi Player](https://github.com/MrUjjwalG/movi-player)** (`movi-player/element/slim` + `/movi.wasm`) — zero uploads and zero server transcoding.
  - Because Movi Player uses **WebCodecs**, it requires **HTTPS** (automatic when deployed with **Dokploy** / Let's Encrypt, or `http://localhost`) and **Safari 18+** on iPhone/iPad (Chrome/Edge on Windows).
  - Normal `.mp4` users never download the WASM engine.
  - When playing `.mkv`, open the **CC** menu in the player bar to switch embedded audio or subtitle tracks.
- Because iOS Safari blocks unmuted autoplay before a user tap, if the other device presses Play first you'll see a **Tap to Unlock & Sync Play** button — one tap unlocks playback and jumps straight to the synced timestamp.
- Fullscreen mode keeps floating emojis and controls visible even inside Safari (using container fullscreen with a viewport-fullscreen fallback).
- Local volume is always independent per device.
