import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ALLOWED_EMOJIS = ['😂', '🔥', '❤️', '😮', '👏', '😭', '🎉', '🍿', '😘', '💋', '😏'];
export const ALLOWED_RATES = [0.75, 1, 1.25, 1.5, 2];

export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const MAX_REACTIONS_PER_ROOM = 40;
export const PLAY_SCHEDULE_LEAD_MS = 250;
export const SEEK_PLAYING_LEAD_MS = 120;

export const PORT = Number(process.env.PORT) || 3433;
export const HOST = process.env.HOST || '0.0.0.0';
export const STATIC_DIR = path.resolve(
  process.env.STATIC_DIR || path.join(__dirname, '..', '..', 'client', 'dist')
);

export const MAX_ROOM_PEERS = Math.max(2, Math.min(20, Number(process.env.MAX_ROOM_PEERS) || 4));
export const MAX_WS_PER_IP = Math.max(4, Number(process.env.MAX_WS_PER_IP) || 16);
export const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';

export const ROOM_TTL_HOURS = Math.max(1, Number(process.env.ROOM_TTL_HOURS) || 48);
export const REACTION_TTL_HOURS = Math.max(0.5, Number(process.env.REACTION_TTL_HOURS) || 2);
export const ROOM_TTL_MS = ROOM_TTL_HOURS * 60 * 60 * 1000;
export const REACTION_TTL_MS = REACTION_TTL_HOURS * 60 * 60 * 1000;

export const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const WS_MAX_PAYLOAD_BYTES = 16 * 1024;
export const PG_POOL_MAX = Math.max(2, Number(process.env.PG_POOL_MAX) || 10);

export const RATE_LIMITS = {
  httpPerIp: { max: 120, windowMs: 60 * 1000 },
  createRoomPerFp: { max: 6, windowMs: 10 * 60 * 1000 },
  createRoomPerIp: { max: 12, windowMs: 10 * 60 * 1000 },
  lookupRoomPerIp: { max: 40, windowMs: 60 * 1000 },
  deleteRoomPerIp: { max: 20, windowMs: 10 * 60 * 1000 },
  wsConnectPerIp: { max: 30, windowMs: 60 * 1000 },
  wsJoinPerIp: { max: 30, windowMs: 60 * 1000 },
  wsJoinPerFp: { max: 20, windowMs: 60 * 1000 },
  wsNtpPerSocket: { max: 30, windowMs: 10 * 1000 },
  wsJoinPerSocket: { max: 10, windowMs: 60 * 1000 },
  wsControlPerSocket: { max: 20, windowMs: 5 * 1000 },
  wsRatePerSocket: { max: 12, windowMs: 5 * 1000 },
  wsMediaPerSocket: { max: 10, windowMs: 10 * 1000 },
  wsSyncPerSocket: { max: 10, windowMs: 10 * 1000 },
  wsStatusPerSocket: { max: 15, windowMs: 10 * 1000 },
  wsReactBurstPerSocket: { max: 6, windowMs: 1000 },
  wsReactMinPerSocket: { max: 40, windowMs: 60 * 1000 },
  wsReactPerIp: { max: 90, windowMs: 60 * 1000 },
};
