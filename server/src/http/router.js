import { serverNowMs } from '../clock.js';
import {
  ALLOWED_EMOJIS,
  ALLOWED_RATES,
  MAX_ROOM_PEERS,
  RATE_LIMITS,
  REACTION_TTL_HOURS,
  ROOM_TTL_HOURS,
  STATIC_DIR,
  TRUST_PROXY,
} from '../config.js';
import { getClientIp, hashKey, sanitizeFingerprint } from '../rateLimiter.js';
import { normalizeRoomCode } from '../validators.js';
import { createStaticServer } from './staticServer.js';
import { checkHttpLimit, readJsonBody, sendJson } from './utils.js';

export function createHttpHandler({ pool, store, hub, rateLimiter }) {
  const serveStaticFile = createStaticServer(STATIC_DIR);

  return async function handleRequest(req, res) {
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
            activeRooms: hub.activeRoomCount(),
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

      if (
        pathname.startsWith('/api/') &&
        !checkHttpLimit(
          rateLimiter,
          res,
          `http:${ipHash}`,
          RATE_LIMITS.httpPerIp,
          'Too many requests from your network. Please wait a moment.'
        )
      ) {
        return;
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
        const rooms = (await store.listRooms()).map(hub.serializeRoom);
        return sendJson(res, 200, { rooms, maxRoomPeers: MAX_ROOM_PEERS });
      }

      if (pathname === '/api/rooms' && req.method === 'POST') {
        if (
          fpHash &&
          !checkHttpLimit(
            rateLimiter,
            res,
            `create:fp:${fpHash}`,
            RATE_LIMITS.createRoomPerFp,
            'You have created several rooms recently. Please reuse an existing room or wait a few minutes.'
          )
        ) {
          return;
        }
        if (
          !checkHttpLimit(
            rateLimiter,
            res,
            `create:ip:${ipHash}`,
            RATE_LIMITS.createRoomPerIp,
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
        return sendJson(res, 201, { room: hub.serializeRoom(room) });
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
              rateLimiter,
              res,
              `lookup:ip:${ipHash}`,
              RATE_LIMITS.lookupRoomPerIp,
              'Too many room lookup attempts. Please wait a minute.'
            )
          ) {
            return;
          }
          const room = await store.getRoom(code);
          if (!room) return sendJson(res, 404, { error: 'Room not found' });
          const peers = hub.getRoomPeers(code);
          return sendJson(res, 200, {
            room: hub.serializeRoom(room),
            peers,
            reactions: await store.getRecentReactions(code),
            isFull: peers.length >= MAX_ROOM_PEERS,
            maxRoomPeers: MAX_ROOM_PEERS,
          });
        }

        if (req.method === 'DELETE') {
          if (
            !checkHttpLimit(
              rateLimiter,
              res,
              `delete:ip:${ipHash}`,
              RATE_LIMITS.deleteRoomPerIp,
              'Too many delete requests. Please wait a few minutes.'
            )
          ) {
            return;
          }
          const deleted = await store.deleteRoom(code);
          if (!deleted) return sendJson(res, 404, { error: 'Room not found' });
          hub.closeDeletedRoom(code);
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
  };
}
