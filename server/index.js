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
import {
  createRateLimiter,
  createSocketRateChecker,
  getClientIp,
  hashKey,
  sanitizeFingerprint,
} from './rateLimiter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3433;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_ROOM_PEERS = Math.max(2, Math.min(20, Number(process.env.MAX_ROOM_PEERS) || 4));
const MAX_WS_PER_IP = Math.max(4, Number(process.env.MAX_WS_PER_IP) || 16);
const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';
const STATIC_DIR = path.resolve(
  process.env.STATIC_DIR || path.join(__dirname, '..', 'client', 'dist')
);

const { pool, target: dbTarget } = await openDatabase();
const store = createRoomStore(pool);
const rateLimiter = createRateLimiter();

// Map<roomCode, Map<clientId, ClientEntry>>
const activeRooms = new Map();
// Map<ipHash, number>
const activeWsByIp = new Map();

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

function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendRateLimited(res, retryAfterSec, message = 'Too many requests. Please slow down and try again.') {
  sendJson(
    res,
    429,
    { error: message, retryAfterSec },
    { 'Retry-After': String(retryAfterSec) }
  );
}

function checkHttpLimit(res, key, max, windowMs, message) {
  const result = rateLimiter.consume(key, max, windowMs);
  if (!result.allowed) {
    sendRateLimited(res, result.retryAfterSec, message);
    return false;
  }
  return true;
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
  const peerCount = activeRooms.get(room.code)?.size ?? 0;
  return {
    ...room,
    serverNow: now,
    currentTime: computeTargetMediaTime(room, now),
    peerCount,
    maxPeers: MAX_ROOM_PEERS,
  };
}

async function broadcastRoomState(code, actorName = null, action = null) {
  const room = await store.getRoom(code);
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
      try {
        await pool.query('SELECT 1');
        return sendJson(res, 200, {
          ok: true,
          db: 'postgres',
          serverNow: serverNowMs(),
          activeRooms: activeRooms.size,
        });
      } catch (err) {
        console.error('[Health check DB error]', err.message);
        return sendJson(res, 503, {
          ok: false,
          db: 'unavailable',
          error: 'Database unavailable',
        });
      }
    }

    const clientIp = getClientIp(req, TRUST_PROXY);
    const ipHash = hashKey(clientIp);
    const fpHash = sanitizeFingerprint(req.headers['x-device-id']);

    if (pathname.startsWith('/api/')) {
      if (
        !checkHttpLimit(
          res,
          `http:${ipHash}`,
          120,
          60 * 1000,
          'Too many requests from your network. Please wait a moment.'
        )
      ) {
        return;
      }
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        emojis: ALLOWED_EMOJIS,
        playbackRates: ALLOWED_RATES,
        maxRoomPeers: MAX_ROOM_PEERS,
        roomTtlHours: ROOM_TTL_HOURS,
        reactionTtlHours: REACTION_TTL_HOURS,
      });
    }

    if (pathname === '/api/time' && req.method === 'GET') {
      const t1 = serverNowMs();
      return sendJson(res, 200, { t1, t2: serverNowMs() });
    }

    if (pathname === '/api/rooms' && req.method === 'GET') {
      const rooms = (await store.listRooms()).map(serializeRoomForClient);
      return sendJson(res, 200, { rooms, maxRoomPeers: MAX_ROOM_PEERS });
    }

    if (pathname === '/api/rooms' && req.method === 'POST') {
      if (
        fpHash &&
        !checkHttpLimit(
          res,
          `create:fp:${fpHash}`,
          6,
          10 * 60 * 1000,
          'You have created several rooms recently. Please reuse an existing room or wait a few minutes.'
        )
      ) {
        return;
      }
      if (
        !checkHttpLimit(
          res,
          `create:ip:${ipHash}`,
          12,
          10 * 60 * 1000,
          'Room creation limit reached for your network. Try again in a few minutes.'
        )
      ) {
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const room = await store.createRoom({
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
        if (
          !checkHttpLimit(
            res,
            `lookup:ip:${ipHash}`,
            40,
            60 * 1000,
            'Too many room lookup attempts. Please wait a minute.'
          )
        ) {
          return;
        }
        const room = await store.getRoom(code);
        if (!room) return sendJson(res, 404, { error: 'Room not found' });
        const peers = getRoomPeers(code);
        return sendJson(res, 200, {
          room: serializeRoomForClient(room),
          peers,
          reactions: await store.getRecentReactions(code),
          isFull: peers.length >= MAX_ROOM_PEERS,
          maxRoomPeers: MAX_ROOM_PEERS,
        });
      }

      if (req.method === 'DELETE') {
        if (
          !checkHttpLimit(
            res,
            `delete:ip:${ipHash}`,
            20,
            10 * 60 * 1000,
            'Too many delete requests. Please wait a few minutes.'
          )
        ) {
          return;
        }
        const deleted = await store.deleteRoom(code);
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
  const clientIp = getClientIp(req, TRUST_PROXY);
  const ipHash = hashKey(clientIp);

  // Enforce per-IP WebSocket connection rate & concurrency limits.
  const connRate = rateLimiter.consume(`wsconn:ip:${ipHash}`, 30, 60 * 1000);
  if (!connRate.allowed) {
    sendWs(ws, {
      type: 'rate_limited',
      message: 'Too many connection attempts. Please wait a moment and retry.',
      retryAfterSec: connRate.retryAfterSec,
    });
    ws.close(4029, 'Rate limited');
    return;
  }

  const currentConns = activeWsByIp.get(ipHash) || 0;
  if (currentConns >= MAX_WS_PER_IP) {
    sendWs(ws, {
      type: 'rate_limited',
      message: 'Too many active connections from your network.',
      retryAfterSec: 15,
    });
    ws.close(4029, 'Too many connections');
    return;
  }
  activeWsByIp.set(ipHash, currentConns + 1);

  const allowMsg = createSocketRateChecker();

  const client = {
    id: crypto.randomUUID().slice(0, 8),
    ws,
    ipHash,
    deviceHash: null,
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
  };

  let wsReleased = false;
  const releaseWsCount = () => {
    if (wsReleased) return;
    wsReleased = true;
    const next = (activeWsByIp.get(ipHash) || 1) - 1;
    if (next <= 0) activeWsByIp.delete(ipHash);
    else activeWsByIp.set(ipHash, next);
  };

  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    // Capture t1 synchronously before any async work for accurate NTP offset estimation.
    const t1 = serverNowMs();

    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendWs(ws, { type: 'error', message: 'Invalid JSON message' });
    }

    if (!msg || typeof msg.type !== 'string') return;

    // 1. NTP four-timestamp sync (handled synchronously with zero DB wait)
    if (msg.type === 'ntp:req') {
      if (!allowMsg('ntp', 30, 10_000)) return;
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

    void handleWsMessage(msg).catch((err) => {
      console.error('[WS handler error]', err.message);
      sendWs(ws, { type: 'error', message: 'Database error. Please try again.' });
    });
  });

  async function handleWsMessage(msg) {
    // 2. Join a room (enforces max MAX_ROOM_PEERS + per-IP/fingerprint limits)
    if (msg.type === 'room:join') {
      if (!allowMsg('join', 10, 60_000)) {
        return sendWs(ws, {
          type: 'rate_limited',
          message: 'Too many join attempts. Please wait a moment.',
        });
      }
      const joinIpLimit = rateLimiter.consume(`wsjoin:ip:${ipHash}`, 30, 60 * 1000);
      if (!joinIpLimit.allowed) {
        return sendWs(ws, {
          type: 'rate_limited',
          message: 'Too many join attempts from your network. Please wait a moment.',
          retryAfterSec: joinIpLimit.retryAfterSec,
        });
      }

      const code = normalizeRoomCode(msg.code);
      if (!code) {
        return sendWs(ws, { type: 'error', message: 'Invalid room code' });
      }
      const room = await store.getRoom(code);
      if (!room) {
        return sendWs(ws, { type: 'room:missing', code });
      }

      const fpHash = sanitizeFingerprint(msg.deviceId);
      if (fpHash) {
        const joinFpLimit = rateLimiter.consume(`wsjoin:fp:${fpHash}`, 20, 60 * 1000);
        if (!joinFpLimit.allowed) {
          return sendWs(ws, {
            type: 'rate_limited',
            message: 'Too many join attempts from this device. Please wait a moment.',
            retryAfterSec: joinFpLimit.retryAfterSec,
          });
        }
        client.deviceHash = fpHash;
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      let bucket = activeRooms.get(code);
      if (!bucket) {
        bucket = new Map();
        activeRooms.set(code, bucket);
      }

      const alreadyInRoom = bucket.has(client.id);
      if (!alreadyInRoom && bucket.size >= MAX_ROOM_PEERS) {
        // Allow the exact same device profile to reclaim its stale tab slot when reconnecting.
        let replacedId = null;
        if (fpHash) {
          for (const [existingId, existing] of bucket.entries()) {
            if (existing.deviceHash === fpHash) {
              replacedId = existingId;
              try {
                existing.ws.close(4009, 'Replaced by newer tab');
              } catch {
                // noop
              }
              bucket.delete(existingId);
              break;
            }
          }
        }
        if (!replacedId) {
          return sendWs(ws, {
            type: 'room:full',
            code,
            maxPeers: MAX_ROOM_PEERS,
          });
        }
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

      const isNewJoin = !alreadyInRoom;
      bucket.set(client.id, client);
      await store.touchRoom(code);

      const recentReactions = await store.getRecentReactions(code);
      if (ws.readyState !== WebSocket.OPEN) return;

      sendWs(ws, {
        type: 'room:joined',
        selfId: client.id,
        state: serializeRoomForClient(room),
        peers: getRoomPeers(code),
        reactions: recentReactions,
        maxPeers: MAX_ROOM_PEERS,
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
        if (!allowMsg('ctrl', 20, 5_000)) return;
        const next = await store.setPlaying(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        await broadcastRoomState(code, client.name, 'play');
        break;
      }

      case 'player:pause': {
        if (!allowMsg('ctrl', 20, 5_000)) return;
        const next = await store.setPaused(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        await broadcastRoomState(code, client.name, 'pause');
        break;
      }

      case 'player:seek': {
        if (!allowMsg('ctrl', 20, 5_000)) return;
        const next = await store.seekTo(code, msg.mediaTime);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        await broadcastRoomState(code, client.name, 'seek');
        break;
      }

      case 'player:rate': {
        if (!allowMsg('ctrl', 12, 5_000)) return;
        const next = await store.setRate(code, msg.rate);
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        await broadcastRoomState(code, client.name, 'rate');
        break;
      }

      case 'room:media': {
        if (!allowMsg('media', 10, 10_000)) return;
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

        const next = await store.setMediaInfo(code, { videoName, videoUrl, videoDuration });
        if (!next) return sendWs(ws, { type: 'room:missing', code });
        await broadcastRoomState(code, client.name, 'media');
        break;
      }

      case 'room:request_state': {
        if (!allowMsg('sync', 10, 10_000)) return;
        const room = await store.getRoom(code);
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
        if (!allowMsg('status', 15, 10_000)) return;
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
        if (!allowMsg('react_burst', 6, 1_000) || !allowMsg('react_min', 40, 60_000)) {
          return;
        }
        if (!rateLimiter.consume(`react:ip:${ipHash}`, 90, 60 * 1000).allowed) {
          return;
        }

        const room = await store.getRoom(code);
        if (!room) return sendWs(ws, { type: 'room:missing', code });
        const reactionTime = Number.isFinite(Number(msg.mediaTime))
          ? Number(msg.mediaTime)
          : computeTargetMediaTime(room);

        const reaction = await store.addReaction(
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
  }

  ws.on('close', () => {
    releaseWsCount();
    removeClientFromRoom(client);
  });

  ws.on('error', () => {
    releaseWsCount();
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

async function runRetentionCleanup() {
  try {
    const { deletedRooms, deletedReactions } = await store.pruneExpired(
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

await runRetentionCleanup();
const cleanupTimer = setInterval(() => {
  void runRetentionCleanup();
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

server.listen(PORT, HOST, () => {
  console.log(`VideoSync listening on http://${HOST}:${PORT}`);
  console.log(`PostgreSQL database: ${dbTarget}`);
  console.log(`Static assets: ${STATIC_DIR}`);
  console.log(
    `Retention: rooms=${ROOM_TTL_HOURS}h inactive, reactions=${REACTION_TTL_HOURS}h | maxPeers=${MAX_ROOM_PEERS} | trustProxy=${TRUST_PROXY}`
  );
});

function shutdown() {
  clearInterval(heartbeatTimer);
  clearInterval(cleanupTimer);
  rateLimiter.stop();
  wss.close(() => {
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
