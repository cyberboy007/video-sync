import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRoomSocket } from '../hooks/useRoomSocket';
import { detectClientDevice, formatFileSize, formatTime } from '../lib/syncEngine';
import type { FloatingEmoji } from '../types';
import { EmojiBar } from './EmojiBar';
import { SyncBadge } from './SyncBadge';
import { VideoPlayer } from './VideoPlayer';

interface RoomViewProps {
  roomCode: string;
  displayName: string;
  onDisplayNameChange: (name: string) => void;
  onLeave: (reason?: string) => void;
}

export function RoomView({
  roomCode,
  displayName,
  onDisplayNameChange,
  onLeave,
}: RoomViewProps) {
  const deviceLabel = useMemo(() => detectClientDevice(), []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const objectUrlRef = useRef<string | null>(null);

  const [videoSrc, setVideoSrc] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [videoLabel, setVideoLabel] = useState('');
  const [videoSizeLabel, setVideoSizeLabel] = useState('');
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const [shareUrlWithRoom, setShareUrlWithRoom] = useState(true);
  const [copied, setCopied] = useState(false);
  const [driftMs, setDriftMs] = useState<number | null>(null);
  const [floatingEmojis, setFloatingEmojis] = useState<FloatingEmoji[]>([]);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const {
    connectionStatus,
    roomState,
    peers,
    maxPeers,
    selfId,
    recentReactions,
    latestNotice,
    lastReactionEvent,
    ntp,
    ntpClockRef,
    sendPlay,
    sendPause,
    sendSeek,
    sendRate,
    sendReaction,
    sendMediaInfo,
    reportPeerStatus,
    forceResync,
  } = useRoomSocket({
    roomCode,
    displayName,
    deviceLabel,
    onRoomMissing: () => onLeave(`Room "${roomCode}" was not found.`),
    onRoomDeleted: () => onLeave(`Room "${roomCode}" was deleted.`),
    onRoomFull: (cap) =>
      onLeave(`Room "${roomCode}" is full (maximum ${cap} viewers per room).`),
  });

  // Cleanup object URL on unmount
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  // Ephemeral notice banner on video player
  useEffect(() => {
    if (!latestNotice) return;
    setNoticeText(latestNotice.text);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNoticeText(null);
    }, 2600);
  }, [latestNotice]);

  // Spawn floating emoji when a reaction arrives
  useEffect(() => {
    if (!lastReactionEvent) return;
    const { reaction, id } = lastReactionEvent;
    const key = `${reaction.id}-${id}`;
    const item: FloatingEmoji = {
      key,
      emoji: reaction.emoji,
      senderName: reaction.senderName,
      xPercent: 18 + Math.random() * 64,
      driftX: (Math.random() - 0.5) * 90,
      rotateDeg: (Math.random() - 0.5) * 24,
      scale: 0.9 + Math.random() * 0.35,
    };
    setFloatingEmojis((prev) => [...prev.slice(-16), item]);
    const timer = window.setTimeout(() => {
      setFloatingEmojis((prev) => prev.filter((e) => e.key !== key));
    }, 2700);
    return () => window.clearTimeout(timer);
  }, [lastReactionEvent]);

  // Periodically report RTT & drift only when values change meaningfully (light on bandwidth/CPU).
  const lastReportedRef = useRef<{ rtt: number | null; drift: number | null }>({
    rtt: null,
    drift: null,
  });
  useEffect(() => {
    if (connectionStatus !== 'connected' || !ntp.synced) return;
    const id = window.setInterval(() => {
      const nextRtt = Math.round(ntp.rttMs);
      const nextDrift = driftMs === null ? null : Math.round(driftMs);
      const prev = lastReportedRef.current;
      const rttChanged = prev.rtt === null || Math.abs(nextRtt - prev.rtt) >= 5;
      const driftChanged =
        nextDrift !== prev.drift &&
        (prev.drift === null || nextDrift === null || Math.abs(nextDrift - prev.drift) >= 15);
      if (!rttChanged && !driftChanged) return;
      lastReportedRef.current = { rtt: nextRtt, drift: nextDrift };
      reportPeerStatus({
        rttMs: nextRtt,
        driftMs: nextDrift ?? undefined,
      });
    }, 4000);
    return () => window.clearInterval(id);
  }, [connectionStatus, ntp.synced, ntp.rttMs, driftMs, reportPeerStatus]);

  const loadLocalFile = useCallback(
    (file: File) => {
      setVideoError(null);
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      const nextUrl = URL.createObjectURL(file);
      objectUrlRef.current = nextUrl;
      setSelectedFile(file);
      setVideoSrc(nextUrl);
      setVideoLabel(file.name);
      setVideoSizeLabel(formatFileSize(file.size));
      setVideoDuration(null);
      setShowUrlInput(false);

      reportPeerStatus({
        hasVideo: true,
        videoName: file.name,
        videoDuration: null,
        ready: false,
        buffering: false,
      });
      // Share filename hint only (never uploads the file!)
      if (!roomState?.videoName) {
        sendMediaInfo({ videoName: file.name });
      }
    },
    [reportPeerStatus, roomState?.videoName, sendMediaInfo]
  );

  const loadDirectUrl = useCallback(
    (rawUrl: string, broadcastToRoom: boolean) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          setVideoError('Only http:// or https:// video URLs are supported.');
          return;
        }
      } catch {
        setVideoError('Please enter a valid video URL.');
        return;
      }

      setVideoError(null);
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      const label = trimmed.split('/').pop()?.split('?')[0] || trimmed;
      setSelectedFile(null);
      setVideoSrc(trimmed);
      setVideoLabel(label);
      setVideoSizeLabel('Stream URL');
      setVideoDuration(null);
      setShowUrlInput(false);
      setUrlDraft('');

      reportPeerStatus({
        hasVideo: true,
        videoName: label,
        videoDuration: null,
        ready: false,
        buffering: false,
      });

      if (broadcastToRoom) {
        sendMediaInfo({ videoName: label, videoUrl: trimmed });
      }
    },
    [reportPeerStatus, sendMediaInfo]
  );

  const handleCopyInvite = async () => {
    const shareUrl = `${window.location.origin}/room/${roomCode}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      const temp = document.createElement('input');
      temp.value = shareUrl;
      document.body.appendChild(temp);
      temp.select();
      document.execCommand('copy');
      temp.remove();
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const handleSendEmoji = useCallback(
    (emoji: string, mediaTime = 0) => {
      sendReaction(emoji, mediaTime);
    },
    [sendReaction]
  );

  const handleMediaLoaded = useCallback(
    (dur: number) => {
      setVideoDuration(dur);
      reportPeerStatus({
        hasVideo: true,
        videoName: videoLabel,
        videoDuration: dur,
        ready: true,
        buffering: false,
      });
      if (!roomState?.videoDuration && dur > 0) {
        sendMediaInfo({ videoDuration: dur, videoName: videoLabel });
      }
    },
    [reportPeerStatus, roomState?.videoDuration, sendMediaInfo, videoLabel]
  );

  const handleBufferingChange = useCallback(
    (buffering: boolean) => {
      reportPeerStatus({ buffering });
    },
    [reportPeerStatus]
  );

  const durationMismatch = useMemo(() => {
    const durations = peers
      .map((p) => p.videoDuration)
      .filter((d): d is number => typeof d === 'number' && d > 0);
    if (durations.length < 2) return null;
    const min = Math.min(...durations);
    const max = Math.max(...durations);
    if (max - min > 1.5) {
      return `Video lengths differ by ${Math.round(max - min)}s (${formatTime(min)} vs ${formatTime(max)}). Check that both devices opened the same cut.`;
    }
    return null;
  }, [peers]);

  const pickerCard = (
    <div
      className={`picker-dropzone${dragActive ? ' drag-active' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const file = e.dataTransfer.files?.[0];
        if (file) loadLocalFile(file);
      }}
    >
      <div className="picker-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
          <path d="M10 9.5l5 2.5-5 2.5v-5z" fill="currentColor" fillOpacity="0.25" />
        </svg>
      </div>
      <h2>Select your local video</h2>
      <p className="picker-sub">
        Pick the video file stored on this {deviceLabel}. Nothing is uploaded — playback
        stays crisp and instant over local storage.
      </p>

      {roomState?.videoName && (
        <div className="hint-pill">
          <span>Room video hint:</span>
          <strong>{roomState.videoName}</strong>
          {roomState.videoDuration ? ` (${formatTime(roomState.videoDuration)})` : ''}
        </div>
      )}

      <div className="picker-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => fileInputRef.current?.click()}
        >
          Choose Video File
        </button>

        {roomState?.videoUrl && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => loadDirectUrl(roomState.videoUrl, false)}
          >
            Open Shared URL
          </button>
        )}

        <button
          type="button"
          className="link-btn"
          onClick={() => setShowUrlInput((v) => !v)}
        >
          {showUrlInput ? 'Hide URL option' : 'Or paste direct video URL'}
        </button>
      </div>

      {showUrlInput && (
        <form
          className="url-form"
          onSubmit={(e) => {
            e.preventDefault();
            loadDirectUrl(urlDraft, shareUrlWithRoom);
          }}
        >
          <input
            type="url"
            className="text-input"
            placeholder="https://example.com/movie.mp4"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            required
          />
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={shareUrlWithRoom}
              onChange={(e) => setShareUrlWithRoom(e.target.checked)}
            />
            <span>Share this URL with the room</span>
          </label>
          <button type="submit" className="btn btn-secondary btn-sm">
            Load URL
          </button>
        </form>
      )}

      <p className="picker-footnote">
        Supports <strong>.mp4</strong> natively plus <strong>.mkv, .avi, HEVC, AC-3 &amp; DTS</strong>{' '}
        via built-in Movi Player (requires HTTPS + Safari 18+ on iPhone/iPad).
      </p>
    </div>
  );

  return (
    <div className="room-shell">
      <input
        ref={fileInputRef}
        type="file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) loadLocalFile(file);
          e.target.value = '';
        }}
      />

      <header className="room-header">
        <div className="room-header-left">
          <button
            type="button"
            className="icon-back-btn"
            onClick={() => onLeave()}
            aria-label="Back to rooms"
            title="Back to rooms"
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
          <div className="room-identity">
            <div className="room-title-row">
              <span className="room-title">
                {roomState?.name || 'Watch Room'}
              </span>
              <span className="room-code-tag mono">{roomCode}</span>
            </div>
            <div className="room-subtitle">
              {peers.length} / {maxPeers} viewers connected
              {videoSizeLabel ? ` · ${videoSizeLabel}` : ''}
            </div>
          </div>
        </div>

        <div className="room-header-right">
          <SyncBadge
            connectionStatus={connectionStatus}
            ntp={ntp}
            driftMs={driftMs}
            onForceResync={forceResync}
          />
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCopyInvite()}>
            {copied ? 'Link Copied!' : 'Copy Invite'}
          </button>
        </div>
      </header>

      {videoError && (
        <div className="alert-banner room-banner" role="alert">
          <span>{videoError}</span>
          <button type="button" className="alert-close" onClick={() => setVideoError(null)}>
            ×
          </button>
        </div>
      )}

      {durationMismatch && (
        <div className="alert-banner alert-warn room-banner" role="status">
          <span>{durationMismatch}</span>
        </div>
      )}

      <div className="room-layout">
        <div className="room-stage-col">
          <VideoPlayer
            videoSrc={videoSrc}
            selectedFile={selectedFile}
            videoLabel={videoLabel}
            roomState={roomState}
            ntpClockRef={ntpClockRef}
            floatingEmojis={floatingEmojis}
            noticeText={noticeText}
            onPlay={sendPlay}
            onPause={sendPause}
            onSeek={sendSeek}
            onRateChange={sendRate}
            onSendEmoji={handleSendEmoji}
            onForceResync={forceResync}
            onMediaLoaded={handleMediaLoaded}
            onBufferingChange={handleBufferingChange}
            onDriftSample={setDriftMs}
            onVideoError={setVideoError}
            onChangeVideoClick={() => fileInputRef.current?.click()}
            emptySlot={pickerCard}
          />

          <div className="stage-bottom-bar">
            <EmojiBar
              onSend={(emoji) => handleSendEmoji(emoji, roomState?.currentTime ?? 0)}
              disabled={connectionStatus !== 'connected'}
            />
          </div>
        </div>

        <aside className="room-sidebar">
          <section className="side-card">
            <div className="side-card-head">
              <h3>In This Room</h3>
              <span className="pill-count">
                {peers.length} / {maxPeers}
              </span>
            </div>
            <div className="peer-list">
              {peers.length === 0 ? (
                <div className="empty-muted">Connecting…</div>
              ) : (
                peers.map((peer) => {
                  const isSelf = peer.id === selfId;
                  return (
                    <div key={peer.id} className="peer-row">
                      <div className="peer-avatar" aria-hidden="true">
                        {peer.device === 'iPad' || peer.device === 'iPhone'
                          ? '📱'
                          : '💻'}
                      </div>
                      <div className="peer-info">
                        <div className="peer-name-row">
                          <span className="peer-name">
                            {peer.name}
                            {isSelf ? ' (you)' : ''}
                          </span>
                          <span className="peer-device-tag">{peer.device}</span>
                        </div>
                        <div className="peer-status">
                          {peer.buffering ? (
                            <span className="status-amber">Buffering…</span>
                          ) : peer.ready ? (
                            <span className="status-green">
                              Video ready
                              {peer.videoDuration ? ` · ${formatTime(peer.videoDuration)}` : ''}
                            </span>
                          ) : peer.hasVideo ? (
                            <span className="status-amber">Loading video…</span>
                          ) : (
                            <span className="status-muted">No video picked</span>
                          )}
                          {peer.rttMs !== null && (
                            <span className="mono peer-rtt"> · {peer.rttMs}ms</span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="self-edit-row">
              <label htmlFor="self-name-input">Display name</label>
              <input
                id="self-name-input"
                type="text"
                className="text-input text-input-sm"
                maxLength={32}
                value={displayName}
                onChange={(e) => onDisplayNameChange(e.target.value)}
              />
              <span className="muted-xs">Max {maxPeers} viewers per room · No sign-up</span>
            </div>
          </section>

          <section className="side-card">
            <div className="side-card-head">
              <h3>Recent Reactions</h3>
              {videoDuration && (
                <span className="mono muted-xs">{formatTime(videoDuration)}</span>
              )}
            </div>
            {recentReactions.length === 0 ? (
              <div className="empty-muted">Tap an emoji below the video to react!</div>
            ) : (
              <div className="reaction-feed">
                {[...recentReactions].reverse().slice(0, 8).map((r) => (
                  <div key={r.id} className="reaction-row">
                    <span className="reaction-glyph">{r.emoji}</span>
                    <span className="reaction-sender">{r.senderName}</span>
                    <span className="reaction-time mono">{formatTime(r.mediaTime)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
