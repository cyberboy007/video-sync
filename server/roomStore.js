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

export function createRoomStore(pool) {
  async function getRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return null;
    const { rows } = await pool.query('SELECT * FROM rooms WHERE code = $1', [
      normalized,
    ]);
    return rowToRoom(rows[0]);
  }

  async function listRooms() {
    const { rows } = await pool.query(
      'SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 30'
    );
    return rows.map(rowToRoom);
  }

  async function createRoom({ name = '', videoName = '', videoUrl = '' } = {}) {
    const now = serverNowMs();
    const epochNow = Math.round(now);
    const cleanName = sanitizeText(name, 60);
    const cleanVideoName = sanitizeText(videoName, 160);
    const cleanVideoUrl = sanitizeVideoUrl(videoUrl);

    for (let attempt = 0; attempt < 10; attempt++) {
      const code = generateCode(6);
      const { rows } = await pool.query(
        `
        INSERT INTO rooms (
          code, name, video_name, video_url, video_duration,
          is_playing, anchor_media_time, anchor_server_time, playback_rate,
          seq, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, NULL, FALSE, 0, $5, 1.0, 1, $6, $7)
        ON CONFLICT (code) DO NOTHING
        RETURNING *
        `,
        [code, cleanName, cleanVideoName, cleanVideoUrl, now, epochNow, epochNow]
      );
      if (rows[0]) {
        return rowToRoom(rows[0]);
      }
    }
    throw new Error('Could not generate a unique room code');
  }

  async function deleteRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return false;
    const result = await pool.query('DELETE FROM rooms WHERE code = $1', [
      normalized,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async function touchRoom(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return;
    await pool.query('UPDATE rooms SET updated_at = $1 WHERE code = $2', [
      Math.round(serverNowMs()),
      normalized,
    ]);
  }

  async function setPlaying(code, mediaTime) {
    const room = await getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime =
      mediaTime !== undefined
        ? clampMediaTime(mediaTime, room.videoDuration)
        : computeTargetMediaTime(room, now);
    const scheduledStart = now + PLAY_SCHEDULE_LEAD_MS;

    const { rows } = await pool.query(
      `
      UPDATE rooms
      SET is_playing = TRUE,
          anchor_media_time = $1,
          anchor_server_time = $2,
          playback_rate = $3,
          seq = seq + 1,
          updated_at = $4
      WHERE code = $5
      RETURNING *
      `,
      [targetTime, scheduledStart, room.playbackRate, Math.round(now), room.code]
    );
    return rowToRoom(rows[0]);
  }

  async function setPaused(code, mediaTime) {
    const room = await getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime =
      mediaTime !== undefined
        ? clampMediaTime(mediaTime, room.videoDuration)
        : computeTargetMediaTime(room, now);

    const { rows } = await pool.query(
      `
      UPDATE rooms
      SET is_playing = FALSE,
          anchor_media_time = $1,
          anchor_server_time = $2,
          playback_rate = $3,
          seq = seq + 1,
          updated_at = $4
      WHERE code = $5
      RETURNING *
      `,
      [targetTime, now, room.playbackRate, Math.round(now), room.code]
    );
    return rowToRoom(rows[0]);
  }

  async function seekTo(code, mediaTime) {
    const room = await getRoom(code);
    if (!room) return null;
    const now = serverNowMs();
    const targetTime = clampMediaTime(mediaTime, room.videoDuration);
    const anchorTime = room.isPlaying ? now + 120 : now;

    const { rows } = await pool.query(
      `
      UPDATE rooms
      SET is_playing = $1,
          anchor_media_time = $2,
          anchor_server_time = $3,
          playback_rate = $4,
          seq = seq + 1,
          updated_at = $5
      WHERE code = $6
      RETURNING *
      `,
      [room.isPlaying, targetTime, anchorTime, room.playbackRate, Math.round(now), room.code]
    );
    return rowToRoom(rows[0]);
  }

  async function setRate(code, rawRate) {
    const room = await getRoom(code);
    if (!room) return null;
    const num = Number(rawRate);
    const rate = ALLOWED_RATES.includes(num) ? num : 1;
    const now = serverNowMs();
    const currentMedia = computeTargetMediaTime(room, now);

    const { rows } = await pool.query(
      `
      UPDATE rooms
      SET is_playing = $1,
          anchor_media_time = $2,
          anchor_server_time = $3,
          playback_rate = $4,
          seq = seq + 1,
          updated_at = $5
      WHERE code = $6
      RETURNING *
      `,
      [room.isPlaying, currentMedia, now, rate, Math.round(now), room.code]
    );
    return rowToRoom(rows[0]);
  }

  async function setMediaInfo(code, { videoName, videoUrl, videoDuration } = {}) {
    const room = await getRoom(code);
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

    const { rows } = await pool.query(
      `
      UPDATE rooms
      SET video_name = $1,
          video_url = $2,
          video_duration = $3,
          seq = seq + 1,
          updated_at = $4
      WHERE code = $5
      RETURNING *
      `,
      [nextName, nextUrl, nextDuration, now, room.code]
    );
    return rowToRoom(rows[0]);
  }

  async function addReaction(code, senderName, emoji, mediaTime) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return null;
    if (!ALLOWED_EMOJIS.includes(emoji)) return null;
    const room = await getRoom(normalized);
    if (!room) return null;

    const cleanSender = sanitizeText(senderName, 32) || 'Guest';
    const createdAt = Math.round(serverNowMs());
    const safeMediaTime = clampMediaTime(mediaTime, room.videoDuration);

    let inserted;
    try {
      const { rows } = await pool.query(
        `
        INSERT INTO reactions (room_code, sender_name, emoji, media_time, created_at)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id
        `,
        [normalized, cleanSender, emoji, safeMediaTime, createdAt]
      );
      inserted = rows[0];
    } catch (err) {
      // Room deleted concurrently (foreign_key_violation)
      if (err?.code === '23503') return null;
      throw err;
    }

    await pool.query(
      `
      DELETE FROM reactions
      WHERE room_code = $1
        AND id NOT IN (
          SELECT id FROM reactions
          WHERE room_code = $1
          ORDER BY id DESC
          LIMIT $2
        )
      `,
      [normalized, MAX_REACTIONS_PER_ROOM]
    );
    await pool.query('UPDATE rooms SET updated_at = $1 WHERE code = $2', [
      createdAt,
      normalized,
    ]);

    return {
      id: Number(inserted.id),
      roomCode: normalized,
      senderName: cleanSender,
      emoji,
      mediaTime: safeMediaTime,
      createdAt,
    };
  }

  async function getRecentReactions(code) {
    const normalized = normalizeRoomCode(code);
    if (!normalized) return [];
    const cutoff = Math.round(serverNowMs() - REACTION_TTL_MS);
    const { rows } = await pool.query(
      `
      SELECT id, sender_name, emoji, media_time, created_at
      FROM reactions
      WHERE room_code = $1
        AND created_at >= $2
      ORDER BY id DESC
      LIMIT 20
      `,
      [normalized, cutoff]
    );
    return rows.reverse().map((r) => ({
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
  async function pruneExpired(activeRoomCodes = new Set()) {
    const now = Math.round(serverNowMs());
    const reactionCutoff = now - REACTION_TTL_MS;
    const roomCutoff = now - ROOM_TTL_MS;
    const activeList = Array.from(activeRoomCodes);

    const reactionRes = await pool.query(
      'DELETE FROM reactions WHERE created_at < $1',
      [reactionCutoff]
    );

    if (activeList.length > 0) {
      await pool.query(
        'UPDATE rooms SET updated_at = $1 WHERE updated_at < $2 AND code = ANY($3::text[])',
        [now, roomCutoff, activeList]
      );
    }

    const roomRes =
      activeList.length > 0
        ? await pool.query(
            'DELETE FROM rooms WHERE updated_at < $1 AND NOT (code = ANY($2::text[]))',
            [roomCutoff, activeList]
          )
        : await pool.query('DELETE FROM rooms WHERE updated_at < $1', [
            roomCutoff,
          ]);

    return {
      deletedRooms: roomRes.rowCount ?? 0,
      deletedReactions: reactionRes.rowCount ?? 0,
    };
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
