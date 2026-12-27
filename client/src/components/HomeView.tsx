import { useCallback, useEffect, useState } from 'react';
import { getDeviceFingerprint } from '../lib/fingerprint';
import { formatTime } from '../lib/syncEngine';
import { DEFAULT_MAX_ROOM_PEERS, type RoomState } from '../types';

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
  const [maxRoomPeers, setMaxRoomPeers] = useState<number>(DEFAULT_MAX_ROOM_PEERS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(flashMessage ?? null);

  const loadRooms = useCallback(async () => {
    try {
      const res = await fetch('/api/rooms');
      if (!res.ok) return;
      const data = await res.json();
      setRooms(Array.isArray(data.rooms) ? data.rooms : []);
      if (Number(data.maxRoomPeers) > 0) {
        setMaxRoomPeers(Number(data.maxRoomPeers));
      }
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
      const deviceId = await getDeviceFingerprint();
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': deviceId,
        },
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
      const deviceId = await getDeviceFingerprint();
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
        headers: { 'X-Device-Id': deviceId },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Room not found');
      if (data.isFull) {
        throw new Error(
          `Room "${code}" is full (max ${data.maxRoomPeers || maxRoomPeers} viewers per room).`
        );
      }
      onEnterRoom(data.room.code);
    } catch (err: any) {
      setError(err.message || 'Could not join room');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRoom = async (code: string) => {
    try {
      const deviceId = await getDeviceFingerprint();
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
        method: 'DELETE',
        headers: { 'X-Device-Id': deviceId },
      });
      if (res.status === 429) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || 'Too many requests. Please wait a moment.');
        return;
      }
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
            <p className="brand-subtitle">Watch videos together in real time</p>
          </div>
        </div>

        <label className="name-pill">
          <span>Display name</span>
          <input
            type="text"
            value={displayName}
            maxLength={32}
            onChange={(e) => onDisplayNameChange(e.target.value)}
            placeholder="Your name"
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
          <div className="hero-badge">
            <span className="status-dot dot-good" />
            <span>No sign-up required · Free &amp; private · Up to {maxRoomPeers} per room</span>
          </div>
          <h2>Watch videos together, perfectly in sync.</h2>
          <p>
            Create a private room, share the invite link, and hit play at the exact same
            moment across phones, tablets, and laptops. Pause, seek, change speed, and
            send live reactions — while every video file stays strictly on your own device.
          </p>
        </section>

        <section className="feature-strip" aria-label="Highlights">
          <div className="feature-card">
            <div className="feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <path d="M9 12l2 2 4-4" />
              </svg>
            </div>
            <div>
              <strong>Zero Uploads</strong>
              <span>Files play locally on each device</span>
            </div>
          </div>

          <div className="feature-card">
            <div className="feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            </div>
            <div>
              <strong>No Sign-Up Needed</strong>
              <span>No accounts, emails, or passwords</span>
            </div>
          </div>

          <div className="feature-card">
            <div className="feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </div>
            <div>
              <strong>Up to {maxRoomPeers} Viewers</strong>
              <span>Focused private rooms for watch nights</span>
            </div>
          </div>

          <div className="feature-card">
            <div className="feature-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="4" width="20" height="16" rx="2.5" />
                <path d="M10 9l5 3-5 3V9z" fill="currentColor" fillOpacity="0.22" />
              </svg>
            </div>
            <div>
              <strong>MP4 &amp; MKV Ready</strong>
              <span>Built-in decoder &amp; subtitle support</span>
            </div>
          </div>
        </section>

        <section className="action-grid">
          <form className="panel panel-host" onSubmit={handleCreate}>
            <div className="panel-top-row">
              <span className="panel-kicker">Host a Watch Party</span>
              <span className="panel-limit-tag">Max {maxRoomPeers} users</span>
            </div>
            <h3>Create a Private Room</h3>
            <p className="panel-desc">
              Get an instant 6-character code and shareable link. No account required —
              start watching in seconds.
            </p>
            <input
              type="text"
              className="text-input"
              placeholder="Room name (optional), e.g. Friday Movie Night"
              maxLength={60}
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-full" disabled={busy}>
              Create Room
            </button>
          </form>

          <form className="panel" onSubmit={handleJoin}>
            <div className="panel-top-row">
              <span className="panel-kicker">Join Friends</span>
              <span className="panel-limit-tag">Instant access</span>
            </div>
            <h3>Enter a Room Code</h3>
            <p className="panel-desc">
              Already have a code from someone in your group? Enter it below or open their
              invite link directly.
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
              <h3>
                Active &amp; Recent Rooms{' '}
                <span className="muted-xs">· max {maxRoomPeers} per room · expire after 2 days inactive</span>
              </h3>
              <button type="button" className="link-btn" onClick={() => void loadRooms()}>
                Refresh
              </button>
            </div>

            <div className="room-list">
              {rooms.map((room) => {
                const cap = room.maxPeers || maxRoomPeers;
                const isFull = room.peerCount >= cap;
                return (
                  <div key={room.code} className={`room-card${isFull ? ' is-full' : ''}`}>
                    <button
                      type="button"
                      className="room-card-main"
                      onClick={() => onEnterRoom(room.code)}
                    >
                      <div className="room-card-top">
                        <span className="room-code-tag mono">{room.code}</span>
                        <span className="room-card-title">
                          {room.name || 'Watch Room'}
                        </span>
                        {isFull && <span className="full-tag">Full</span>}
                      </div>
                      <div className="room-card-meta">
                        <span>
                          <span
                            className={`status-dot ${
                              isFull
                                ? 'dot-warn'
                                : room.peerCount > 0
                                  ? 'dot-good'
                                  : 'dot-idle'
                            }`}
                          />{' '}
                          {room.peerCount}/{cap} viewers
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
                );
              })}
            </div>
          </section>
        )}

        <section className="how-section" aria-label="How it works">
          <div className="how-step-card">
            <span className="step-num">1</span>
            <div>
              <strong>Keep the video on each device</strong>
              <p>Everyone opens their own copy of the same MP4 or MKV file — zero uploading or streaming lag.</p>
            </div>
          </div>
          <div className="how-step-card">
            <span className="step-num">2</span>
            <div>
              <strong>Create a room &amp; share the link</strong>
              <p>No sign-up needed. Invite up to {maxRoomPeers - 1} friends using the 6-character code or link.</p>
            </div>
          </div>
          <div className="how-step-card">
            <span className="step-num">3</span>
            <div>
              <strong>Hit play together</strong>
              <p>Play, pause, skip, scrub, and react with live emojis while every screen stays tightly synchronized.</p>
            </div>
          </div>
        </section>

        <footer className="home-footer">
          <div className="footer-left">
            <strong>VideoSync</strong>
            <span>Private watch rooms · Up to {maxRoomPeers} viewers per room</span>
          </div>
          <div className="footer-right">
            <span>Rooms auto-delete after 2 days inactive</span>
            <span>·</span>
            <span>Reactions clear after 2 hours</span>
            <span>·</span>
            <span>Fair-use rate limits enabled</span>
          </div>
        </footer>
      </main>
    </div>
  );
}
