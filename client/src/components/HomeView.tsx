import { useCallback, useEffect, useState } from 'react';
import { formatTime } from '../lib/syncEngine';
import type { RoomState } from '../types';

interface HomeViewProps {
  displayName: string;
  onDisplayNameChange: (name: string) => void;
  onEnterRoom: (code: string) => void;
  flashMessage?: string | null;
}

export function HomeView({
  displayName,
  onDisplayNameChange,
  onEnterRoom,
  flashMessage,
}: HomeViewProps) {
  const [roomName, setRoomName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [rooms, setRooms] = useState<RoomState[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(flashMessage ?? null);

  const loadRooms = useCallback(async () => {
    try {
      const res = await fetch('/api/rooms');
      if (!res.ok) return;
      const data = await res.json();
      setRooms(Array.isArray(data.rooms) ? data.rooms : []);
    } catch {
      // Ignore transient offline errors on initial load.
    }
  }, []);

  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  useEffect(() => {
    if (flashMessage) setError(flashMessage);
  }, [flashMessage]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not create room');
      onEnterRoom(data.room.code);
    } catch (err: any) {
      setError(err.message || 'Could not create room');
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim().toUpperCase();
    if (!code) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Room not found');
      onEnterRoom(data.room.code);
    } catch (err: any) {
      setError(err.message || 'Could not join room');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRoom = async (code: string) => {
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setRooms((prev) => prev.filter((r) => r.code !== code));
      }
    } catch {
      // noop
    }
  };

  return (
    <div className="home-shell">
      <header className="home-header">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
              <path d="M8 5.2v13.6a.8.8 0 0 0 1.22.68l10.6-6.8a.8.8 0 0 0 0-1.36L9.22 4.52A.8.8 0 0 0 8 5.2z" />
            </svg>
          </div>
          <div>
            <h1 className="brand-title">VideoSync</h1>
            <p className="brand-subtitle">NTP-synced watch room for iPad &amp; Laptop</p>
          </div>
        </div>

        <label className="name-pill">
          <span>Your name</span>
          <input
            type="text"
            value={displayName}
            maxLength={32}
            onChange={(e) => onDisplayNameChange(e.target.value)}
            placeholder="e.g. Laptop or iPad"
          />
        </label>
      </header>

      <main className="home-main">
        {error && (
          <div className="alert-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="alert-close" onClick={() => setError(null)}>
              ×
            </button>
          </div>
        )}

        <section className="home-hero">
          <h2>Press play together, down to the millisecond.</h2>
          <p>
            Open the same downloaded video on each device — nothing gets uploaded. Play,
            pause, jump forward/back, and send emojis in real time using NTP clock sync.
          </p>
        </section>

        <section className="action-grid">
          <form className="panel" onSubmit={handleCreate}>
            <div className="panel-kicker">Host</div>
            <h3>Create a Room</h3>
            <p className="panel-desc">
              Generates a short 6-character code and saves the room state in SQLite.
            </p>
            <input
              type="text"
              className="text-input"
              placeholder="Room name (optional), e.g. Movie Night"
              maxLength={60}
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-full" disabled={busy}>
              Create Room
            </button>
          </form>

          <form className="panel" onSubmit={handleJoin}>
            <div className="panel-kicker">Join</div>
            <h3>Enter Room Code</h3>
            <p className="panel-desc">
              Type the code from the other screen or open the shared invite link directly.
            </p>
            <input
              type="text"
              className="text-input code-input mono"
              placeholder="e.g. K7M4P2"
              maxLength={10}
              autoCapitalize="characters"
              autoComplete="off"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
            />
            <button
              type="submit"
              className="btn btn-secondary btn-full"
              disabled={busy || joinCode.trim().length < 4}
            >
              Join Room
            </button>
          </form>
        </section>

        {rooms.length > 0 && (
          <section className="recent-section">
            <div className="section-head">
              <h3>Saved Rooms <span className="muted-xs">· auto-deleted after 2 days inactive</span></h3>
              <button type="button" className="link-btn" onClick={() => void loadRooms()}>
                Refresh
              </button>
            </div>

            <div className="room-list">
              {rooms.map((room) => (
                <div key={room.code} className="room-card">
                  <button
                    type="button"
                    className="room-card-main"
                    onClick={() => onEnterRoom(room.code)}
                  >
                    <div className="room-card-top">
                      <span className="room-code-tag mono">{room.code}</span>
                      <span className="room-card-title">
                        {room.name || 'Untitled Room'}
                      </span>
                    </div>
                    <div className="room-card-meta">
                      <span>
                        <span
                          className={`status-dot ${room.peerCount > 0 ? 'dot-good' : 'dot-idle'}`}
                        />{' '}
                        {room.peerCount} online
                      </span>
                      <span>
                        {room.isPlaying ? 'Playing' : 'Paused'} · {formatTime(room.currentTime)}
                      </span>
                      {room.videoName && (
                        <span className="truncate">{room.videoName}</span>
                      )}
                    </div>
                  </button>
                  <button
                    type="button"
                    className="icon-del-btn"
                    title="Delete room"
                    aria-label={`Delete room ${room.code}`}
                    onClick={() => void handleDeleteRoom(room.code)}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 6h18" />
                      <path d="M8 6V4h8v2" />
                      <path d="M6 6l1 14h10l1-14" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        <footer className="home-footer">
          <div className="how-steps">
            <div><strong>1.</strong> Put the video file on both devices</div>
            <div><strong>2.</strong> Create a room &amp; open the link on your iPad</div>
            <div><strong>3.</strong> Pick the file locally &amp; press Play</div>
          </div>
        </footer>
      </main>
    </div>
  );
}
