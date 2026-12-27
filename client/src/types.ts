export const DEFAULT_EMOJIS = ['😂', '🔥', '❤️', '😮', '👏', '😭', '🎉', '🍿', '😘', '💋', '😏'] as const;
export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
export const DEFAULT_MAX_ROOM_PEERS = 4;

export interface RoomState {
  code: string;
  name: string;
  videoName: string;
  videoUrl: string;
  videoDuration: number | null;
  isPlaying: boolean;
  anchorMediaTime: number;
  anchorServerTime: number;
  playbackRate: number;
  seq: number;
  createdAt: number;
  updatedAt: number;
  serverNow: number;
  currentTime: number;
  peerCount: number;
  maxPeers?: number;
}

export interface PeerInfo {
  id: string;
  name: string;
  device: string;
  hasVideo: boolean;
  videoName: string;
  videoDuration: number | null;
  ready: boolean;
  buffering: boolean;
  rttMs: number | null;
  driftMs: number | null;
}

export interface ReactionItem {
  id: number;
  senderName: string;
  emoji: string;
  mediaTime: number;
  createdAt: number;
}

export interface FloatingEmoji {
  key: string;
  emoji: string;
  senderName: string;
  xPercent: number;
  driftX: number;
  rotateDeg: number;
  scale: number;
}

export interface NtpSnapshot {
  offsetMs: number;
  rttMs: number;
  samples: number;
  synced: boolean;
  lastSyncedAt: number | null;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
