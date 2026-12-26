import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_DB_PATH = path.resolve(process.cwd(), 'data', 'videosync.db');

export function openDatabase(dbPath = process.env.DB_PATH || DEFAULT_DB_PATH) {
  const resolved = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const db = new DatabaseSync(resolved);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      video_name TEXT NOT NULL DEFAULT '',
      video_url TEXT NOT NULL DEFAULT '',
      video_duration REAL,
      is_playing INTEGER NOT NULL DEFAULT 0,
      anchor_media_time REAL NOT NULL DEFAULT 0,
      anchor_server_time REAL NOT NULL DEFAULT 0,
      playback_rate REAL NOT NULL DEFAULT 1.0,
      seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_code TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      emoji TEXT NOT NULL,
      media_time REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (room_code) REFERENCES rooms(code) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_reactions_room_created
      ON reactions(room_code, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_reactions_created
      ON reactions(created_at);

    CREATE INDEX IF NOT EXISTS idx_rooms_updated
      ON rooms(updated_at);
  `);

  return { db, path: resolved };
}
