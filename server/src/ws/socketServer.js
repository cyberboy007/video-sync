import crypto from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { serverNowMs } from '../clock.js';
import {
  HEARTBEAT_INTERVAL_MS,
  MAX_ROOM_PEERS,
  RATE_LIMITS,
  TRUST_PROXY,
  WS_MAX_PAYLOAD_BYTES,
} from '../config.js';
import {
  createSocketRateChecker,
  getClientIp,
  hashKey,
  sanitizeFingerprint,
} from '../rateLimiter.js';
import {
  computeTargetMediaTime,
  detectDeviceLabel,
  normalizeRoomCode,
  sanitizeText,
  sanitizeVideoUrl,
} from '../validators.js';
import { sendWs } from './roomHub.js';

export function attachWebSocketServer({ server, store, hub, rateLimiter }) {
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  });

  wss.on('connection', (ws, req) => {
    const clientIp = getClientIp(req, TRUST_PROXY);
    const ipHash = hashKey(clientIp);

    const connRate = rateLimiter.consume(
      `wsconn:ip:${ipHash}`,
      RATE_LIMITS.wsConnectPerIp.max,
      RATE_LIMITS.wsConnectPerIp.windowMs
    );
    if (!connRate.allowed) {
      sendWs(ws, {
        type: 'rate_limited',
        message: 'Too many connection attempts. Please wait a moment and retry.',
        retryAfterSec: connRate.retryAfterSec,
      });
      ws.close(4029, 'Rate limited');
      return;
    }

    if (!hub.acquireIpSlot(ipHash)) {
      sendWs(ws, {
        type: 'rate_limited',
        message: 'Too many active connections from your network.',
        retryAfterSec: 15,
      });
      ws.close(4029, 'Too many connections');
      return;
    }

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
    const cleanup = () => {
      if (!wsReleased) {
        wsReleased = true;
        hub.releaseIpSlot(ipHash);
      }
      hub.removeClient(client);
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
        if (!allowMsg('ntp', RATE_LIMITS.wsNtpPerSocket.max, RATE_LIMITS.wsNtpPerSocket.windowMs)) {
          return;
        }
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

      void handleMessage(msg).catch((err) => {
        console.error('[WS handler error]', err.message);
        sendWs(ws, { type: 'error', message: 'Database error. Please try again.' });
      });
    });

    async function handleJoin(msg) {
      if (!allowMsg('join', RATE_LIMITS.wsJoinPerSocket.max, RATE_LIMITS.wsJoinPerSocket.windowMs)) {
        return sendWs(ws, {
          type: 'rate_limited',
          message: 'Too many join attempts. Please wait a moment.',
        });
      }
      const joinIpLimit = rateLimiter.consume(
        `wsjoin:ip:${ipHash}`,
        RATE_LIMITS.wsJoinPerIp.max,
        RATE_LIMITS.wsJoinPerIp.windowMs
      );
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
        const joinFpLimit = rateLimiter.consume(
          `wsjoin:fp:${fpHash}`,
          RATE_LIMITS.wsJoinPerFp.max,
          RATE_LIMITS.wsJoinPerFp.windowMs
        );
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

      const joined = hub.joinClient(code, client, fpHash);
      if (!joined.ok) {
        return sendWs(ws, {
          type: 'room:full',
          code,
          maxPeers: MAX_ROOM_PEERS,
        });
      }

      client.name = sanitizeText(msg.name, 32) || client.device;
      if (typeof msg.device === 'string') {
        const cleanDevice = sanitizeText(msg.device, 20);
        if (cleanDevice) client.device = cleanDevice;
      }

      await store.touchRoom(code);
      const recentReactions = await store.getRecentReactions(code);
      if (ws.readyState !== WebSocket.OPEN) return;

      sendWs(ws, {
        type: 'room:joined',
        selfId: client.id,
        state: hub.serializeRoom(room),
        peers: hub.getRoomPeers(code),
        reactions: recentReactions,
        maxPeers: MAX_ROOM_PEERS,
      });

      hub.broadcastPeers(code);
      if (joined.isNewJoin) {
        hub.broadcastRoom(
          code,
          { type: 'room:notice', message: `${client.name} joined` },
          client.id
        );
      }
    }

    function updatePeerStatus(msg) {
      if (!allowMsg('status', RATE_LIMITS.wsStatusPerSocket.max, RATE_LIMITS.wsStatusPerSocket.windowMs)) {
        return;
      }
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
      hub.broadcastPeers(client.roomCode);
    }

    async function handleMessage(msg) {
      if (msg.type === 'room:join') {
        return handleJoin(msg);
      }

      if (!client.roomCode) {
        return sendWs(ws, { type: 'error', message: 'Join a room first' });
      }

      const code = client.roomCode;

      switch (msg.type) {
        case 'player:play': {
          if (!allowMsg('ctrl', RATE_LIMITS.wsControlPerSocket.max, RATE_LIMITS.wsControlPerSocket.windowMs)) return;
          const next = await store.setPlaying(code, msg.mediaTime);
          if (!next) return sendWs(ws, { type: 'room:missing', code });
          await hub.broadcastRoomState(code, client.name, 'play');
          break;
        }

        case 'player:pause': {
          if (!allowMsg('ctrl', RATE_LIMITS.wsControlPerSocket.max, RATE_LIMITS.wsControlPerSocket.windowMs)) return;
          const next = await store.setPaused(code, msg.mediaTime);
          if (!next) return sendWs(ws, { type: 'room:missing', code });
          await hub.broadcastRoomState(code, client.name, 'pause');
          break;
        }

        case 'player:seek': {
          if (!allowMsg('ctrl', RATE_LIMITS.wsControlPerSocket.max, RATE_LIMITS.wsControlPerSocket.windowMs)) return;
          const next = await store.seekTo(code, msg.mediaTime);
          if (!next) return sendWs(ws, { type: 'room:missing', code });
          await hub.broadcastRoomState(code, client.name, 'seek');
          break;
        }

        case 'player:rate': {
          if (!allowMsg('ctrl', RATE_LIMITS.wsRatePerSocket.max, RATE_LIMITS.wsRatePerSocket.windowMs)) return;
          const next = await store.setRate(code, msg.rate);
          if (!next) return sendWs(ws, { type: 'room:missing', code });
          await hub.broadcastRoomState(code, client.name, 'rate');
          break;
        }

        case 'room:media': {
          if (!allowMsg('media', RATE_LIMITS.wsMediaPerSocket.max, RATE_LIMITS.wsMediaPerSocket.windowMs)) return;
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
          await hub.broadcastRoomState(code, client.name, 'media');
          break;
        }

        case 'room:request_state': {
          if (!allowMsg('sync', RATE_LIMITS.wsSyncPerSocket.max, RATE_LIMITS.wsSyncPerSocket.windowMs)) return;
          const room = await store.getRoom(code);
          if (!room) return sendWs(ws, { type: 'room:missing', code });
          sendWs(ws, {
            type: 'room:state',
            state: hub.serializeRoom(room),
            actorName: null,
            action: 'sync',
          });
          break;
        }

        case 'peer:status':
          updatePeerStatus(msg);
          break;

        case 'reaction': {
          if (
            !allowMsg('react_burst', RATE_LIMITS.wsReactBurstPerSocket.max, RATE_LIMITS.wsReactBurstPerSocket.windowMs) ||
            !allowMsg('react_min', RATE_LIMITS.wsReactMinPerSocket.max, RATE_LIMITS.wsReactMinPerSocket.windowMs)
          ) {
            return;
          }
          if (
            !rateLimiter.consume(
              `react:ip:${ipHash}`,
              RATE_LIMITS.wsReactPerIp.max,
              RATE_LIMITS.wsReactPerIp.windowMs
            ).allowed
          ) {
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
          hub.broadcastRoom(code, { type: 'reaction', reaction });
          break;
        }

        default:
          break;
      }
    }

    ws.on('close', cleanup);
    ws.on('error', cleanup);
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
  }, HEARTBEAT_INTERVAL_MS);

  return {
    wss,
    close: () =>
      new Promise((resolve) => {
        clearInterval(heartbeatTimer);
        wss.close(() => resolve());
      }),
  };
}
