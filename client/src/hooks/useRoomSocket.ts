import { useCallback, useEffect, useRef, useState } from 'react';
import { getDeviceFingerprint } from '../lib/fingerprint';
import { NtpClock } from '../lib/ntp';
import {
  DEFAULT_MAX_ROOM_PEERS,
  type ConnectionStatus,
  type NtpSnapshot,
  type PeerInfo,
  type ReactionItem,
  type RoomState,
} from '../types';

export interface RoomSocketEvent {
  type: 'state' | 'notice' | 'reaction';
  action?: string | null;
  actorName?: string | null;
  message?: string;
  reaction?: ReactionItem;
  id: number;
}

interface UseRoomSocketOptions {
  roomCode: string;
  displayName: string;
  deviceLabel: string;
  onRoomMissing?: () => void;
  onRoomDeleted?: () => void;
  onRoomFull?: (maxPeers: number) => void;
}

interface PendingStatus {
  name?: string;
  hasVideo?: boolean;
  videoName?: string;
  videoDuration?: number | null;
  ready?: boolean;
  buffering?: boolean;
  rttMs?: number | null;
  driftMs?: number | null;
}

export function useRoomSocket({
  roomCode,
  displayName,
  deviceLabel,
  onRoomMissing,
  onRoomDeleted,
  onRoomFull,
}: UseRoomSocketOptions) {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [maxPeers, setMaxPeers] = useState<number>(DEFAULT_MAX_ROOM_PEERS);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [recentReactions, setRecentReactions] = useState<ReactionItem[]>([]);
  const [latestNotice, setLatestNotice] = useState<{ id: number; text: string } | null>(null);
  const [lastReactionEvent, setLastReactionEvent] = useState<{
    id: number;
    reaction: ReactionItem;
  } | null>(null);
  const [ntp, setNtp] = useState<NtpSnapshot>({
    offsetMs: 0,
    rttMs: 0,
    samples: 0,
    synced: false,
    lastSyncedAt: null,
  });

  const wsRef = useRef<WebSocket | null>(null);
  const ntpClockRef = useRef<NtpClock>(new NtpClock());
  const ntpReqIdRef = useRef(0);
  const latestSeqRef = useRef(0);
  const eventIdRef = useRef(0);
  const pendingStatusRef = useRef<PendingStatus>({});
  const burstTimersRef = useRef<number[]>([]);
  const reconnectTimerRef = useRef<number | null>(null);
  const shouldReconnectRef = useRef(true);
  const retryCountRef = useRef(0);

  const nameRef = useRef(displayName);
  const deviceRef = useRef(deviceLabel);
  const missingCbRef = useRef(onRoomMissing);
  const deletedCbRef = useRef(onRoomDeleted);
  const fullCbRef = useRef(onRoomFull);

  nameRef.current = displayName;
  deviceRef.current = deviceLabel;
  missingCbRef.current = onRoomMissing;
  deletedCbRef.current = onRoomDeleted;
  fullCbRef.current = onRoomFull;

  const sendRaw = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const clearBurstTimers = useCallback(() => {
    for (const id of burstTimersRef.current) {
      window.clearTimeout(id);
    }
    burstTimersRef.current = [];
  }, []);

  const sendNtpPing = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const id = ++ntpReqIdRef.current;
    ws.send(
      JSON.stringify({
        type: 'ntp:req',
        id,
        t0: performance.now(),
      })
    );
  }, []);

  const triggerNtpBurst = useCallback(
    (count = 6) => {
      clearBurstTimers();
      for (let i = 0; i < count; i++) {
        const timer = window.setTimeout(() => {
          sendNtpPing();
        }, i * 110);
        burstTimersRef.current.push(timer);
      }
    },
    [clearBurstTimers, sendNtpPing]
  );

  const pushNotice = useCallback((text: string) => {
    const id = ++eventIdRef.current;
    setLatestNotice({ id, text });
  }, []);

  useEffect(() => {
    shouldReconnectRef.current = true;
    retryCountRef.current = 0;
    latestSeqRef.current = 0;
    ntpClockRef.current.reset();

    const connect = () => {
      if (!shouldReconnectRef.current) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;

      setConnectionStatus(retryCountRef.current === 0 ? 'connecting' : 'reconnecting');
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.addEventListener('open', () => {
        retryCountRef.current = 0;
        setConnectionStatus('connected');
        triggerNtpBurst(8);
        void getDeviceFingerprint().then((deviceId) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              type: 'room:join',
              code: roomCode,
              name: nameRef.current,
              device: deviceRef.current,
              deviceId,
            })
          );
          if (Object.keys(pendingStatusRef.current).length > 0) {
            ws.send(
              JSON.stringify({
                type: 'peer:status',
                ...pendingStatusRef.current,
              })
            );
          }
        });
      });

      ws.addEventListener('message', (event) => {
        const t3 = performance.now();
        let msg: any;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (msg.type) {
          case 'ntp:res': {
            const snap = ntpClockRef.current.recordSample(
              Number(msg.t0),
              Number(msg.t1),
              Number(msg.t2),
              t3
            );
            setNtp(snap);
            break;
          }

          case 'room:joined': {
            const state: RoomState = msg.state;
            ntpClockRef.current.seedFromServerNow(state.serverNow);
            latestSeqRef.current = state.seq;
            setSelfId(msg.selfId);
            setRoomState(state);
            setMaxPeers(Number(msg.maxPeers) || state.maxPeers || DEFAULT_MAX_ROOM_PEERS);
            setPeers(Array.isArray(msg.peers) ? msg.peers : []);
            setRecentReactions(Array.isArray(msg.reactions) ? msg.reactions : []);
            break;
          }

          case 'room:state': {
            const state: RoomState = msg.state;
            if (state.seq < latestSeqRef.current) return;
            latestSeqRef.current = state.seq;
            ntpClockRef.current.seedFromServerNow(state.serverNow);
            setRoomState(state);
            if (msg.actorName && msg.action && msg.action !== 'sync') {
              const label =
                msg.action === 'play'
                  ? `${msg.actorName} pressed play`
                  : msg.action === 'pause'
                    ? `${msg.actorName} paused`
                    : msg.action === 'seek'
                      ? `${msg.actorName} jumped`
                      : msg.action === 'rate'
                        ? `${msg.actorName} changed speed to ${state.playbackRate}x`
                        : msg.action === 'media'
                          ? `${msg.actorName} updated video info`
                          : '';
              if (label) pushNotice(label);
            }
            break;
          }

          case 'room:peers': {
            setPeers(Array.isArray(msg.peers) ? msg.peers : []);
            break;
          }

          case 'room:notice': {
            if (typeof msg.message === 'string') {
              pushNotice(msg.message);
            }
            break;
          }

          case 'reaction': {
            const reaction: ReactionItem = msg.reaction;
            if (!reaction) return;
            setRecentReactions((prev) => [...prev.slice(-24), reaction]);
            setLastReactionEvent({ id: ++eventIdRef.current, reaction });
            break;
          }

          case 'room:missing': {
            shouldReconnectRef.current = false;
            missingCbRef.current?.();
            break;
          }

          case 'room:deleted': {
            shouldReconnectRef.current = false;
            deletedCbRef.current?.();
            break;
          }

          case 'room:full': {
            shouldReconnectRef.current = false;
            fullCbRef.current?.(Number(msg.maxPeers) || DEFAULT_MAX_ROOM_PEERS);
            break;
          }

          case 'rate_limited': {
            if (typeof msg.message === 'string') {
              pushNotice(msg.message);
            }
            break;
          }

          default:
            break;
        }
      });

      ws.addEventListener('close', () => {
        clearBurstTimers();
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (!shouldReconnectRef.current) {
          setConnectionStatus('disconnected');
          return;
        }
        setConnectionStatus('reconnecting');
        const delay = Math.min(6000, 700 * Math.pow(1.6, retryCountRef.current));
        retryCountRef.current += 1;
        reconnectTimerRef.current = window.setTimeout(connect, delay);
      });

      ws.addEventListener('error', () => {
        // Let the close handler schedule reconnection.
      });
    };

    connect();

    const ntpInterval = window.setInterval(() => {
      sendNtpPing();
    }, 15_000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          triggerNtpBurst(5);
          wsRef.current.send(JSON.stringify({ type: 'room:request_state' }));
        } else if (shouldReconnectRef.current && !wsRef.current) {
          connect();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      shouldReconnectRef.current = false;
      clearBurstTimers();
      window.clearInterval(ntpInterval);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [roomCode, clearBurstTimers, pushNotice, sendNtpPing, triggerNtpBurst]);

  // Keep name synced if user updates it inside the room.
  useEffect(() => {
    if (!displayName) return;
    pendingStatusRef.current = { ...pendingStatusRef.current, name: displayName };
    sendRaw({ type: 'peer:status', name: displayName });
  }, [displayName, sendRaw]);

  const sendPlay = useCallback(
    (mediaTime: number) => sendRaw({ type: 'player:play', mediaTime }),
    [sendRaw]
  );

  const sendPause = useCallback(
    (mediaTime: number) => sendRaw({ type: 'player:pause', mediaTime }),
    [sendRaw]
  );

  const sendSeek = useCallback(
    (mediaTime: number) => sendRaw({ type: 'player:seek', mediaTime }),
    [sendRaw]
  );

  const sendRate = useCallback(
    (rate: number) => sendRaw({ type: 'player:rate', rate }),
    [sendRaw]
  );

  const sendReaction = useCallback(
    (emoji: string, mediaTime: number) => sendRaw({ type: 'reaction', emoji, mediaTime }),
    [sendRaw]
  );

  const sendMediaInfo = useCallback(
    (info: { videoName?: string; videoUrl?: string; videoDuration?: number | null }) =>
      sendRaw({ type: 'room:media', ...info }),
    [sendRaw]
  );

  const reportPeerStatus = useCallback(
    (status: PendingStatus) => {
      pendingStatusRef.current = { ...pendingStatusRef.current, ...status };
      sendRaw({ type: 'peer:status', ...status });
    },
    [sendRaw]
  );

  const forceResync = useCallback(() => {
    triggerNtpBurst(6);
    sendRaw({ type: 'room:request_state' });
    pushNotice('Clock re-synced');
  }, [pushNotice, sendRaw, triggerNtpBurst]);

  return {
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
  };
}
