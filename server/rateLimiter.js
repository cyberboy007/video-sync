import crypto from 'node:crypto';
import net from 'node:net';

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_BUCKETS = 20_000;
const FINGERPRINT_RE = /^[a-f0-9]{16,64}$/i;

export function normalizeIp(raw) {
  if (typeof raw !== 'string') return 'unknown';
  let ip = raw.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1') return '127.0.0.1';
  return net.isIP(ip) ? ip : 'unknown';
}

export function getClientIp(req, trustProxy = process.env.TRUST_PROXY !== 'false') {
  if (trustProxy) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string') {
      const normalized = normalizeIp(cfIp);
      if (normalized !== 'unknown') return normalized;
    }

    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const first = xff.split(',')[0];
      const normalized = normalizeIp(first);
      if (normalized !== 'unknown') return normalized;
    }

    const xri = req.headers['x-real-ip'];
    if (typeof xri === 'string') {
      const normalized = normalizeIp(xri);
      if (normalized !== 'unknown') return normalized;
    }
  }

  return normalizeIp(req.socket?.remoteAddress || '');
}

export function sanitizeFingerprint(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!FINGERPRINT_RE.test(clean)) return null;
  return hashKey(clean);
}

export function hashKey(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

/**
 * Lightweight in-memory fixed/sliding-window rate limiter keyed by IP and/or
 * hashed device fingerprint. Bounded in size and auto-pruned periodically.
 */
export function createRateLimiter() {
  // Map<bucketKey, { count: number, resetAt: number }>
  const buckets = new Map();

  function consume(key, max, windowMs) {
    const now = Date.now();
    let entry = buckets.get(key);

    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= MAX_BUCKETS) {
        prune(now);
        if (buckets.size >= MAX_BUCKETS) {
          // Drop oldest inserted entry to keep memory strictly bounded.
          const firstKey = buckets.keys().next().value;
          if (firstKey !== undefined) buckets.delete(firstKey);
        }
      }
      entry = { count: 1, resetAt: now + windowMs };
      buckets.set(key, entry);
      return {
        allowed: true,
        remaining: Math.max(0, max - 1),
        retryAfterSec: Math.ceil(windowMs / 1000),
      };
    }

    if (entry.count >= max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }

    entry.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, max - entry.count),
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  function prune(now = Date.now()) {
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }

  const cleanupTimer = setInterval(() => prune(), CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  return {
    consume,
    prune,
    stop: () => clearInterval(cleanupTimer),
    size: () => buckets.size,
  };
}

/**
 * Simple per-socket token bucket limiter for WebSocket message types.
 */
export function createSocketRateChecker() {
  const buckets = new Map();

  return function allow(action, max, windowMs) {
    const now = Date.now();
    let entry = buckets.get(action);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + windowMs };
      buckets.set(action, entry);
      return true;
    }
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  };
}
