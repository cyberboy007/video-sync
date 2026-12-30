import { serverNowMs } from './clock.js';

const ROOM_CODE_RE = /^[A-Z0-9]{4,10}$/;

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

export function detectDeviceLabel(userAgent = '') {
  if (/iPad|Macintosh.*Mobile/i.test(userAgent)) return 'iPad';
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Mac OS X/i.test(userAgent)) return 'Mac';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'Device';
}
