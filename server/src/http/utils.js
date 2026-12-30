export function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendRateLimited(
  res,
  retryAfterSec,
  message = 'Too many requests. Please slow down and try again.'
) {
  sendJson(
    res,
    429,
    { error: message, retryAfterSec },
    { 'Retry-After': String(retryAfterSec) }
  );
}

export function checkHttpLimit(rateLimiter, res, key, limit, message) {
  const result = rateLimiter.consume(key, limit.max, limit.windowMs);
  if (!result.allowed) {
    sendRateLimited(res, result.retryAfterSec, message);
    return false;
  }
  return true;
}

export function readJsonBody(req, maxBytes = 16 * 1024) {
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
