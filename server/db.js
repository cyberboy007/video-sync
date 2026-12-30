import pg from 'pg';

const { Pool } = pg;

function resolveSslOption(connectionString) {
  const envFlag = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  const rejectUnauthorized =
    (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase() !== 'false';

  if (envFlag === 'true' || envFlag === '1' || envFlag === 'require') {
    return { rejectUnauthorized };
  }
  if (envFlag === 'false' || envFlag === '0' || envFlag === 'disable') {
    return false;
  }

  try {
    const parsed = new URL(connectionString);
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') {
      return { rejectUnauthorized: sslMode !== 'require' ? true : rejectUnauthorized };
    }
  } catch {
    // Ignore URL parsing errors; let pg report invalid connection string.
  }

  return false;
}

export function maskConnectionUrl(connectionString) {
  try {
    const parsed = new URL(connectionString);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return '<invalid DATABASE_URL>';
  }
}

export async function openDatabase(
  connectionString = process.env.DATABASE_URL
) {
  if (!connectionString || !connectionString.trim()) {
    throw new Error(
      'DATABASE_URL environment variable is required (e.g. postgres://user:pass@host:5432/videosync).'
    );
  }

  const trimmed = connectionString.trim();
  const ssl = resolveSslOption(trimmed);
  const pool = new Pool({
    connectionString: trimmed,
    ssl,
    max: Math.max(2, Number(process.env.PG_POOL_MAX) || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on('error', (err) => {
    console.error('[Postgres pool error]', err.message);
  });

  const maxAttempts = 12;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch (err) {
      if (attempt === maxAttempts) {
        await pool.end().catch(() => {});
        throw new Error(
          `Could not connect to PostgreSQL after ${maxAttempts} attempts: ${err.message}`
        );
      }
      const delayMs = Math.min(4000, 500 * attempt);
      console.warn(
        `[Postgres] Connection attempt ${attempt}/${maxAttempts} failed (${err.message}); retrying in ${delayMs}ms...`
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      video_name TEXT NOT NULL DEFAULT '',
      video_url TEXT NOT NULL DEFAULT '',
      video_duration DOUBLE PRECISION,
      is_playing BOOLEAN NOT NULL DEFAULT FALSE,
      anchor_media_time DOUBLE PRECISION NOT NULL DEFAULT 0,
      anchor_server_time DOUBLE PRECISION NOT NULL DEFAULT 0,
      playback_rate DOUBLE PRECISION NOT NULL DEFAULT 1.0,
      seq INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rooms_updated
      ON rooms(updated_at);

    CREATE TABLE IF NOT EXISTS reactions (
      id BIGSERIAL PRIMARY KEY,
      room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      sender_name TEXT NOT NULL,
      emoji TEXT NOT NULL,
      media_time DOUBLE PRECISION NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reactions_room_created
      ON reactions(room_code, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_reactions_created
      ON reactions(created_at);
  `);

  return {
    pool,
    target: maskConnectionUrl(trimmed),
  };
}
