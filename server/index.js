import http from 'node:http';
import {
  CLEANUP_INTERVAL_MS,
  HOST,
  MAX_ROOM_PEERS,
  PORT,
  REACTION_TTL_HOURS,
  ROOM_TTL_HOURS,
  STATIC_DIR,
  TRUST_PROXY,
} from './src/config.js';
import { openDatabase } from './src/db.js';
import { createHttpHandler } from './src/http/router.js';
import { createRateLimiter } from './src/rateLimiter.js';
import { createRoomStore } from './src/roomStore.js';
import { createRoomHub } from './src/ws/roomHub.js';
import { attachWebSocketServer } from './src/ws/socketServer.js';

const { pool, target: dbTarget } = await openDatabase();
const store = createRoomStore(pool);
const hub = createRoomHub(store);
const rateLimiter = createRateLimiter();

const server = http.createServer(
  createHttpHandler({ pool, store, hub, rateLimiter })
);
const wsServer = attachWebSocketServer({ server, store, hub, rateLimiter });

async function runRetentionCleanup() {
  try {
    const { deletedRooms, deletedReactions } = await store.pruneExpired(
      hub.activeRoomCodes()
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

async function shutdown() {
  clearInterval(cleanupTimer);
  rateLimiter.stop();
  const forceExit = setTimeout(() => process.exit(0), 3000);
  forceExit.unref();

  await wsServer.close();
  await new Promise((resolve) => server.close(() => resolve()));
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
