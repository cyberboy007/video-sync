import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { openDatabase } from './db.js';
import {
  ALLOWED_EMOJIS,
  ALLOWED_RATES,
  REACTION_TTL_HOURS,
  ROOM_TTL_HOURS,
  computeTargetMediaTime,
  createRoomStore,
  normalizeRoomCode,
  sanitizeText,
  sanitizeVideoUrl,
  serverNowMs,
} from './roomStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const STATIC_DIR = path.resolve(
  process.env.STATIC_DIR || path.join(__dirname, '..', 'client', 'dist')
);

const { db, path: dbPath } = openDatabase();
const store = createRoomStore(db);

// Map<roomCode, Map<clientId, ClientEntry>>
const activeRooms = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getRoomPeers(code) {
  const bucket = activeRooms.get(code);
  if (!bucket) return [];
  return Array.from(bucket.values()).map((c) => ({
    id: c.id,
    name: c.name,
    device: c.device,
    hasVideo: c.hasVideo,
    videoName: c.videoName,
    videoDuration: c.videoDuration,
    ready: c.ready,
    buffering: c.buffering,
    rttMs: c.rttMs,
    driftMs: c.driftMs,
  }));
}

function sendWs(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(code, payload, excludeId = null) {
  const bucket = activeRooms.get(code);
  if (!bucket) return;
  const serialized = JSON.stringify(payload);
  for (const [id, client] of bucket.entries()) {
    if (excludeId && id === excludeId) continue;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(serialized);
    }
  }
}

function serializeRoomForClient(room) {
  const now = serverNowMs();
  return {
    ...room,
    serverNow: now,
    currentTime: computeTargetMediaTime(room, now),
    peerCount: activeRooms.get(room.code)?.size ?? 0,
  };
}

function broadcastRoomState(code, actorName = null, action = null) {
  const room = store.getRoom(code);
  if (!room) return;
  broadcastRoom(code, {
    type: 'room:state',
    state: serializeRoomForClient(room),
    actorName,
    action,
  });
}

function broadcastPeers(code) {
  broadcastRoom(code, {
    type: 'room:peers',
    peers: getRoomPeers(code),
  });
}

function serveStaticFile(req, res, pathname) {
  if (!fs.existsSync(STATIC_DIR)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Client build not found. Run npm run build first.');
    return;
  }

  let safePath;
  try {
    safePath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const candidate = path.resolve(STATIC_DIR, '.' + path.posix.normalize('/' + safePath));
  if (candidate !== STATIC_DIR && !candidate.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = candidate;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback for routes without a file extension (e.g., /room/ABC234)
    if (!path.extname(safePath)) {
      filePath = path.join(STATIC_DIR, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isImmutable = safePath.startsWith('/assets/');

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': isImmutable
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = reqUrl;

    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        serverNow: serverNowMs(),
        activeRooms: activeRooms.size,
      });
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        emojis: ALLOWED_EMOJIS,
        playbackRates: ALLOWED_RATES,
      });
    }

    if (pathname === '/api/time' && req.method === 'GET') {
      const t1 = serverNowMs();
      return sendJson(res, 200, { t1, t2: serverNowMs() });
    }

    if (pathname === '/api/rooms' && req.method === 'GET') {
      const rooms = store.listRooms().map(serializeRoomForClient);
      return sendJson(res, 200, { rooms });
    }

    if (pathname === '/api/rooms' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const room = store.createRoom({
        name: body.name,
        videoName: body.videoName,
        videoUrl: body.videoUrl,
      });
      return sendJson(res, 201, { room: serializeRoomForClient(room) });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch) {
      const code = normalizeRoomCode(roomMatch[1]);
      if (!code) {
        return sendJson(res, 400, { error: 'Invalid room code' });
      }

      if (req.method === 'GET') {
        const room = store.getRoom(code);
        if (!room) return sendJson(res, 404, { error: 'Room not found' });
        return sendJson(res, 200, {
          room: serializeRoomForClient(room),
          peers: getRoomPeers(code),
          reactions: store.getRecentReactions(code),
        });
      }

      if (req.method === 'DELETE') {
        const deleted = store.deleteRoom(code);
        if (!deleted) return sendJson(res, 404, { error: 'Room not found' });

        const bucket = activeRooms.get(code);
        if (bucket) {
          broadcastRoom(code, { type: 'room:deleted', code });
          for (const client of bucket.values()) {
            client.ws.close(4004, 'Room deleted');
          }
          activeRooms.delete(code);
        }
        return sendJson(res, 200, { ok: true });
      }
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'API route not found' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    serveStaticFile(req, res, pathname);
  } catch (err) {
    console.error('[HTTP error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 16 * 1024,
});

function detectDeviceLabel(userAgent = '') {
  if (/iPad|Macintosh.*Mobile/i.test(userAgent)) return 'iPad';
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Mac OS X/i.test(userAgent)) return 'Mac';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'Device';
}

function removeClientFromRoom(client) {
  if (!client.roomCode) return;
  const bucket = activeRooms.get(client.roomCode);
  if (!bucket) return;
  bucket.delete(client.id);
  if (bucket.size === 0) {
    activeRooms.delete(client.roomCode);
  } else {
    broadcastPeers(client.roomCode);
    broadcastRoom(client.roomCode, {
      type: 'room:notice',
      message: `${client.name} left`,
    });
  }
  client.roomCode = null;
}

wss.on('connection', (ws, req) => {
  const client = {
    id: crypto.randomUUID().slice(0, 8),
    ws,
    roomCode: null,
    name: 'Guest',
    device: detectDeviceLabel(req.headers['user-agent']),
    hasVideo: false,
    videoName: '',
    videoDuration: null,
    ready: false,
    buffering: false,
    rttMs: null,
    driftMs: null,
    reactionTimestamps: [],
  };

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    // Capture t1 as early as possible for accurate NTP offset estimation.
    const t1 = serverNowMs();

    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendWs(ws, { type: 'error', message: 'Invalid JSON message' });
    }

    if (!msg || typeof msg.type !== 'string') return;

    // 1. NTP four-timestamp sync (can happen before or after joining a room)
    if (msg.type === 'ntp:req') {
      const t0 = Number(msg.t0);
      if (!Number.isFinite(t0)) return;
      return sendWs(ws, {
        type: 'ntp:res',
        id: msg.id,
        t0,
        t1,
        t2: serverNowMs(),
      });
    }

    // 2. Join a room
    if (msg.type === 'room:join') {
      const code = normalizeRoomCode(msg.code);
      if (!code) {
        return sendWs(ws, { type: 'error', message: 'Invalid room code' });
      }
      const room = store.getRoom(code);
      if (!room) {
        return sendWs(ws, { type: 'room:missing', code });
      }

      if (client.roomCode && client.roomCode !== code) {
        removeClientFromRoom(client);
      }

      client.roomCode = code;
      client.name = sanitizeText(msg.name, 32) || client.device;
      if (typeof msg.device === 'string') {
        const cleanDevice = sanitizeText(msg.device, 20);
        if (cleanDevice) client.device = cleanDevice;
      }

      let bucket = activeRooms.get(code);
      if (!bucket) {
        bucket = new Map();
        activeRooms.set(code, bucket);
      }
      const isNewJoin = !bucket.has(client.id);
      bucket.set(client.id, client);
      store.touchRoom(code);

      sendWs(ws, {
        type: 'room:joined',
        selfId: client.id,
        state: serializeRoomForClient(room),
        peers: getRoomPeers(code),
        reactions: store.getRecentReactions(code),
      });

      broadcastPeers(code);
      if (isNewJoin) {
        broadcastRoom(
          code,
          { type: 'room:notice', message: `${client.name} joined` },
          client.id
        );
      }
      return;
    }

    if (!client.roomCode) {
      return sendWs(ws, { type: 'error', message: 'Join a room first' });
    }

    const code = client.roomCode;

    switch (msg.type) {
      case 'player:play': {
        const next = store.setPlaying(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        broadcastRoomState(code, client.name, 'play');
        break;
      }

      case 'player:pause': {
        const next = store.setPaused(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        broadcastRoomState(code, client.name, 'pause');
        break;
      }

      case 'player:seek': {
        const next = store.seekTo(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        broadcastRoomState(code, client.name, 'seek');
        break;
      }

      case 'player:rate': {
        const next = store.setRate(code, msg.rate);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        broadcastRoomState(code, client.name, 'rate');
        break;
      }

      case 'room:media': {
        const videoName =
          msg.videoName !== undefined ? sanitizeText(msg.videoName, 160) : undefined;
        const videoUrl =
          msg.videoUrl !== undefined ? sanitizeVideoUrl(msg.videoUrl) : undefined;
        const videoDuration =
          msg.videoDuration === null
            ? null
            : Number.isFinite(Number(msg.videoDuration)) && Number(msg.videoDuration) > 0
              ? Number(msg.videoDuration)
              : undefined;

        const next = store.setMediaInfo(code, { videoName, videoUrl, videoDuration });
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        broadcastRoomState(code, client.name, 'media');
        break;
      }

      case 'room:request_state': {
        const room = store.getRoom(code);
        if (!room) return sendWs(ws, { type: 'room:missing', code });
        sendWs(ws, {
          type: 'room:state',
          state: serializeRoomForClient(room),
          actorName: null,
          action: 'sync',
        });
        break;
      }

      case 'peer:status': {
        if (typeof msg.name === 'string') {
          const cleanName = sanitizeText(msg.name, 32);
          if (cleanName) client.name = cleanName;
        }
        if (typeof msg.hasVideo === 'boolean') client.hasVideo = msg.hasVideo;
        if (typeof msg.videoName === 'string') {
          client.videoName = sanitizeText(msg.videoName, 160);
        }
        if (msg.videoDuration === null) {
          client.videoDuration = null;
        } else if (Number.isFinite(Number(msg.videoDuration)) && Number(msg.videoDuration) > 0) {
          client.videoDuration = Number(msg.videoDuration);
        }
        if (typeof msg.ready === 'boolean') client.ready = msg.ready;
        if (typeof msg.buffering === 'boolean') client.buffering = msg.buffering;
        if (Number.isFinite(Number(msg.rttMs))) {
          client.rttMs = Math.max(0, Math.round(Number(msg.rttMs)));
        }
        if (Number.isFinite(Number(msg.driftMs))) {
          client.driftMs = Math.round(Number(msg.driftMs));
        }
        broadcastPeers(code);
        break;
      }

      case 'reaction': {
        const now = Date.now();
        client.reactionTimestamps = client.reactionTimestamps.filter(
          (ts) => now - ts < 1000
        );
        if (client.reactionTimestamps.length >= 6) return;
        client.reactionTimestamps.push(now);

        const room = store.getRoom(code);
        if (!room) return sendWs(ws, { type: 'room:missing', code });
        const reactionTime = Number.isFinite(Number(msg.mediaTime))
          ? Number(msg.mediaTime)
          : computeTargetMediaTime(room);

        const reaction = store.addReaction(
          code,
          client.name,
          String(msg.emoji || ''),
          reactionTime
        );
        if (!reaction) return;
        broadcastRoom(code, { type: 'reaction', reaction });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    removeClientFromRoom(client);
  });

  ws.on('error', () => {
    removeClientFromRoom(client);
  });
});

// Clean up silently dropped mobile/iPad connections.
const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

function runRetentionCleanup() {
  try {
    const { deletedRooms, deletedReactions } = store.pruneExpired(
      new Set(activeRooms.keys())
    );
    if (deletedRooms > 0 || deletedReactions > 0) {
      console.log(
        `[Cleanup] Removed ${deletedRooms} expired room(s), ${deletedReactions} expired reaction(s)`
      );
    }
  } catch (err) {
    console.error('[Cleanup error]', err);
  }
}

runRetentionCleanup();
const cleanupTimer = setInterval(runRetentionCleanup, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

server.listen(PORT, HOST, () => {
  console.log(`VideoSync listening on http://${HOST}:${PORT}`);
  console.log(`SQLite database: ${dbPath}`);
  console.log(`Static assets: ${STATIC_DIR}`);
  console.log(
    `Retention: rooms=${ROOM_TTL_HOURS}h inactive, reactions=${REACTION_TTL_HOURS}h`
  );
});

function shutdown() {
  clearInterval(heartbeatTimer);
  clearInterval(cleanupTimer);
  wss.close(() => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
