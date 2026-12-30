# VideoSync

A lightweight, Dockerized watch-party web app that keeps video playback synchronized across phones, tablets, and laptops. **No sign-up required**, **no video uploads**, and **up to 4 viewers per room**.

- **Frontend**: React 19 + TypeScript + Vite (static bundle, zero UI libraries, lazy-loaded `movi-player` for `.mkv`/HEVC/AC-3/DTS/subtitles)
- **Backend**: Node.js 24 (`node:http`) with only **2 runtime dependencies (`ws`, `pg`)**
- **Database**: PostgreSQL (auto-creates `rooms` & `reactions` tables on startup)

## How It Works

1. Keep the same video file on each device (MP4 or MKV — nothing is uploaded).
2. Create a private room and share the 6-character code or invite link (up to 4 viewers per room).
3. Play, pause, `-10s / +10s`, scrub, change speed, and send live emojis:
   - Each device runs a 4-timestamp NTP clock sync (`t0, t1, t2, t3`) over WebSocket against the server's monotonic high-resolution clock.
   - Pressing **Play** schedules playback ~250ms ahead on the shared clock so every screen starts together.
   - A 450ms drift loop gently nudges `playbackRate` for small drift (`45–600ms`) and hard-seeks at `>= 600ms`.

## Run with Docker Compose (Local)

```bash
docker compose up --build -d
```

This starts both `postgres:18-alpine` (persisted in `videosync_pgdata`) and `videosync` on port **`3433`**:
- Laptop: `http://localhost:3433`
- Phone / tablet (same Wi-Fi): `http://<your-lan-ip>:3433`
- Tailscale: `http://<your-tailscale-ip>:3433`

> Note: `postgres:18` stores data under `/var/lib/postgresql`.

To stop:

```bash
docker compose down
```

## Deploy on Dokploy (Using Existing PostgreSQL)

1. Create a database (e.g. `videosync`) inside your existing Postgres service (which must be on `dokploy-network`).
2. In your `videosync` app **Environment** tab, add:
   ```env
   NODE_ENV=production
   PORT=3433
   DATABASE_URL=postgres://<user>:<password>@<postgres-service-name>:5432/videosync
   ROOM_TTL_HOURS=48
   REACTION_TTL_HOURS=2
   MAX_ROOM_PEERS=4
   TRUST_PROXY=true
   ```
   *(If your Postgres requires TLS, also add `DATABASE_SSL=true`.)*
3. You no longer need the old `/data` volume mount on the `videosync` container.
4. Click **Deploy** — tables and indexes are created automatically on startup.

## Run Locally (Without Docker)

Requires Node.js 24+ and a running PostgreSQL instance.

```bash
cp .env.example .env
# Set DATABASE_URL in your shell environment, then:
npm run install:all
npm run build
npm start
```

## Limits, Security & Automatic Cleanup

- **No sign-up required**: Open the site, create a room, and share the link.
- **Max 4 viewers per room** (`MAX_ROOM_PEERS=4`): enforced server-side on WebSocket join; a reconnecting device with the same fingerprint reclaims its own slot.
- **Device fingerprinting & IP rate limiting** (in-memory, hashed keys, behind proxy support via `TRUST_PROXY=true`):
  - HTTP API: `120 req/min` per IP (`POST /api/rooms`: `6 / 10 min` per device & `12 / 10 min` per IP; `GET /api/rooms/:code`: `40 / min`; `DELETE`: `20 / 10 min`).
  - WebSockets: max `16` concurrent sockets per IP (`MAX_WS_PER_IP=16`), `30` new connections/min per IP, plus per-message rate limits for controls, NTP pings, status, and reactions.
- **Automatic cleanup** runs on startup and every 10 minutes (skipping any room with active peers connected):
  - **Rooms**: deleted if inactive/unused for **2 days** (`ROOM_TTL_HOURS=48`). Joining, playing, pausing, seeking, changing speed, updating video info, or reacting refreshes the room's activity timestamp.
  - **Reactions**: deleted after **2 hours** (`REACTION_TTL_HOURS=2`).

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
- **`.mkv`, `.avi`, HEVC, AC-3, E-AC-3, DTS, and embedded subtitles** are played locally via lazy-loaded **[Movi Player](https://github.com/MrUjjwalG/movi-player)** (`movi-player/element/slim` + hashed `movi.wasm`) — zero uploads and zero server transcoding.
  - Requires **HTTPS** (automatic via Dokploy / Let's Encrypt, or `http://localhost`) and **Safari 18+** on iPhone/iPad (Chrome/Edge on Windows).
  - Normal `.mp4` users never download the WASM engine.
  - When playing `.mkv`, open the **CC** menu in the player bar to switch embedded audio or subtitle tracks.
- If the other device presses Play first on iOS Safari, tap **Tap to Unlock & Sync Play** once to unlock audio and jump to the synced timestamp.
- Local volume is always independent per device.
