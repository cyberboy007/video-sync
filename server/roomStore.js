import crypto from 'node:crypto';

export const ALLOWED_EMOJIS = ['😂', '🔥', '❤️', '😮', '👏', '😭', '🎉', '🍿', '😘', '💋', '😏'];
export const ALLOWED_RATES = [0.75, 1, 1.25, 1.5, 2];

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{4,10}$/;
const MAX_REACTIONS_PER_ROOM = 40;
const PLAY_SCHEDULE_LEAD_MS = 250;

export const ROOM_TTL_HOURS = Math.max(
  1,
  Number(process.env.ROOM_TTL_HOURS) || 48
);
export const REACTION_TTL_HOURS = Math.max(
  0.5,
  Number(process.env.REACTION_TTL_HOURS) || 2
);
export const ROOM_TTL_MS = ROOM_TTL_HOURS * 60 * 60 * 1000;
export const REACTION_TTL_MS = REACTION_TTL_HOURS * 60 * 60 * 1000;

// High-resolution monotonic epoch clock so server NTP timestamps never jump backwards.
const BOOT_EPOCH_MS = Date.now();
const BOOT_HR_NS = process.hrtime.bigint();

export function serverNowMs() {
  const elapsedNs = process.hrtime.bigint() - BOOT_HR_NS;
  return BOOT_EPOCH_MS + Number(elapsedNs) / 1e6;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return ROOM_CODE_RE.test(code) ? code : null;
}

export function sanitizeText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

export function sanitizeVideoUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString().slice(0, 1024);
  } catch {
    return '';
  }
}

export function clampMediaTime(value, duration) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  if (Number.isFinite(duration) && duration > 0) {
    return Math.min(num, duration);
  }
  return num;
}

export function computeTargetMediaTime(room, nowMs = serverNowMs()) {
  if (!room.isPlaying) {
    return room.anchorMediaTime;
  }
  const elapsedSec = Math.max(0, (nowMs - room.anchorServerTime) / 1000);
  const projected = room.anchorMediaTime + elapsedSec * room.playbackRate;
  if (Number.isFinite(room.videoDuration) && room.videoDuration > 0) {
    return Math.min(projected, room.videoDuration);
  }
  return projected;
}

function generateCode(length = 6) {
  let out = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function rowToRoom(row) {
  if (!row) return null;
  return {
    code: row.code,
    name: row.name,
    videoName: row.video_name,
    videoUrl: row.video_url,
    videoDuration: row.video_duration === null ? null : Number(row.video_duration),
    isPlaying: Boolean(row.is_playing),
    anchorMediaTime: Number(row.anchor_media_time),
    anchorServerTime: Number(row.anchor_server_time),
    playbackRate: Number(row.playback_rate),
    seq: Number(row.seq),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function createRoomStore(db) {
  const stmts = {
    getRoom: db.prepare('SELECT * FROM rooms WHERE code = ?'),
    listRooms: db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 30'),
    insertRoom: db.prepare(`
      INSERT INTO rooms (
        code, name, video_name, video_url, video_duration,
        is_playing, anchor_media_time, anchor_server_time, playback_rate,
        seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, 1.0, 1, ?, ?)
    `),
    updatePlayback: db.prepare(`
      UPDATE rooms
      SET is_playing = ?,
          anchor_media_time = ?,
          anchor_server_time = ?,
          playback_rate = ?,
          seq = seq + 1,
          updated_at = ?
      WHERE code = ?
    `),
    updateMedia: db.prepare(`
      UPDATE rooms
      SET video_name = ?,
          video_url = ?,
          video_duration = ?,
          seq = seq + 1,
          updated_at = ?
      WHERE code = ?
    `),
    deleteRoom: db.prepare('DELETE FROM rooms WHERE code = ?'),
    touchRoom: db.prepare('UPDATE rooms SET updated_at = ? WHERE code = ?'),
    insertReaction: db.prepare(`
      INSERT INTO reactions (room_code, sender_name, emoji, media_time, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    getRecentReactions: db.prepare(`
      SELECT id, sender_name, emoji, media_time, created_at
      FROM reactions
      WHERE room_code = ?
        AND created_at >= ?
      ORDER BY id DESC
      LIMIT 20
    `),
    pruneReactions: db.prepare(`
      DELETE FROM reactions
      WHERE room_code = ?
        AND id NOT IN (
          SELECT id FROM reactions
          WHERE room_code = ?
          ORDER BY id DESC
          LIMIT ?
        )
    `),
    deleteExpiredReactions: db.prepare(
      'DELETE FROM reactions WHERE created_at < ?'
    ),
    findExpiredRooms: db.prepare(
      'SELECT code FROM rooms WHERE updated_at < ?'
    ),
  };

  function getRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return null;
    return rowToRoom(stmts.getRoom.get(normalized));
  }

  function listRooms() {
    return stmts.listRooms.all().map(rowToRoom);
  }

  function createRoom({ name = '', videoName = '', videoUrl = '' } = {}) {
    const now = serverNowMs();
    const epochNow = Math.round(now);
    const cleanName = sanitizeText(name, 60);
    const cleanVideoName = sanitizeText(videoName, 160);
    const cleanVideoUrl = sanitizeVideoUrl(videoUrl);

    for (let attempt = 0; attempt < 10; attempt++) {
      const code = generateCode(6);
      if (stmts.getRoom.get(code)) continue;
      stmts.insertRoom.run(
        code,
        cleanName,
        cleanVideoName,
        cleanVideoUrl,
        null,
        now,
        epochNow,
        epochNow
      );
      return getRoom(code);
    }
    throw new Error('Could not generate a unique room code');
  }

  function deleteRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return false;
    const result = stmts.deleteRoom.run(normalized);
    return result.changes > 0;
  }

  function touchRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return;
    stmts.touchRoom.run(Math.round(serverNowMs()), normalized);
  }

  function setPlaying(code, mediaTime) {
    const room = getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime =
      mediaTime !== undefined
        ? clampMediaTime(mediaTime, room.videoDuration)
        : computeTargetMediaTime(room, now);
    const scheduledStart = now + PLAY_SCHEDULE_LEAD_MS;

    stmts.updatePlayback.run(
      1,
      targetTime,
      scheduledStart,
      room.playbackRate,
      Math.round(now),
      room.code
    );
    return getRoom(room.code);
  }

  function setPaused(code, mediaTime) {
    const room = getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime =
      mediaTime !== undefined
        ? clampMediaTime(mediaTime, room.videoDuration)
        : computeTargetMediaTime(room, now);

    stmts.updatePlayback.run(
      0,
      targetTime,
      now,
      room.playbackRate,
      Math.round(now),
      room.code
    );
    return getRoom(room.code);
  }

  function seekTo(code, mediaTime) {
    const room = getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime = clampMediaTime(mediaTime, room.videoDuration);
    // Slight future anchor while playing so both devices jump together cleanly.
    const anchorTime = room.isPlaying ? now + 120 : now;

    stmts.updatePlayback.run(
      room.isPlaying ? 1 : 0,
      targetTime,
      anchorTime,
      room.playbackRate,
      Math.round(now),
      room.code
    );
    return getRoom(room.code);
  }

  function setRate(code, rawRate) {
    const room = getRoom(code);
    if (!room) return null;
    const num = Number(rawRate);
    const rate = ALLOWED_RATES.includes(num) ? num : 1;
    const now = serverNowMs();
    const currentMedia = computeTargetMediaTime(room, now);

    stmts.updatePlayback.run(
      room.isPlaying ? 1 : 0,
      currentMedia,
      now,
      rate,
      Math.round(now),
      room.code
    );
    return getRoom(room.code);
  }

  function setMediaInfo(code, { videoName, videoUrl, videoDuration } = {}) {
    const room = getRoom(code);
    if (!room) return null;
    const now = Math.round(serverNowMs());
    const nextName =
      videoName !== undefined ? sanitizeText(videoName, 160) : room.videoName;
    const nextUrl =
      videoUrl !== undefined ? sanitizeVideoUrl(videoUrl) : room.videoUrl;
    let nextDuration = room.videoDuration;
    if (videoDuration === null) {
      nextDuration = null;
    } else if (videoDuration !== undefined) {
      const parsed = Number(videoDuration);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < 86400 * 7) {
        nextDuration = parsed;
      }
    }

    stmts.updateMedia.run(nextName, nextUrl, nextDuration, now, room.code);
    return getRoom(room.code);
  }

  function addReaction(code, senderName, emoji, mediaTime) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return null;
    if (!ALLOWED_EMOJIS.includes(emoji)) return null;
    const room = getRoom(normalized);
    if (!room) return null;

    const cleanSender = sanitizeText(senderName, 32) || 'Guest';
    const createdAt = Math.round(serverNowMs());
    const safeMediaTime = clampMediaTime(mediaTime, room.videoDuration);

    const res = stmts.insertReaction.run(
      normalized,
      cleanSender,
      emoji,
      safeMediaTime,
      createdAt
    );
    stmts.pruneReactions.run(normalized, normalized, MAX_REACTIONS_PER_ROOM);
    stmts.touchRoom.run(createdAt, normalized);

    return {
      id: Number(res.lastInsertRowid),
      roomCode: normalized,
      senderName: cleanSender,
      emoji,
      mediaTime: safeMediaTime,
      createdAt,
    };
  }

  function getRecentReactions(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return [];
    const cutoff = Math.round(serverNowMs() - REACTION_TTL_MS);
    return stmts
      .getRecentReactions
      .all(normalized, cutoff)
      .reverse()
      .map((r) => ({
        id: Number(r.id),
        senderName: r.sender_name,
        emoji: r.emoji,
        mediaTime: Number(r.media_time),
        createdAt: Number(r.created_at),
      }));
  }

  /**
   * Deletes reactions older than REACTION_TTL_MS (default 2 hours) and rooms
   * unused for longer than ROOM_TTL_MS (default 2 days), skipping any room with
   * currently connected clients.
   */
  function pruneExpired(activeRoomCodes = new Set()) {
    const now = Math.round(serverNowMs());
    const reactionCutoff = now - REACTION_TTL_MS;
    const roomCutoff = now - ROOM_TTL_MS;

    const deletedReactions = Number(
      stmts.deleteExpiredReactions.run(reactionCutoff).changes || 0
    );

    const expiredRooms = stmts.findExpiredRooms.all(roomCutoff);
    let deletedRooms = 0;
    for (const row of expiredRooms) {
      if (activeRoomCodes.has(row.code)) {
        stmts.touchRoom.run(now, row.code);
        continue;
      }
      deletedRooms += Number(stmts.deleteRoom.run(row.code).changes || 0);
    }

    return { deletedRooms, deletedReactions };
  }

  return {
    getRoom,
    listRooms,
    createRoom,
    deleteRoom,
    touchRoom,
    setPlaying,
    setPaused,
    seekTo,
    setRate,
    setMediaInfo,
    addReaction,
    getRecentReactions,
    pruneExpired,
  };
}
