import type { RoomState } from '../types';

export function computeTargetMediaTime(state: RoomState, serverNowMs: number): number {
  if (!state.isPlaying) {
    return Math.max(0, state.anchorMediaTime);
  }
  const elapsedSec = Math.max(0, (serverNowMs - state.anchorServerTime) / 1000);
  const projected = state.anchorMediaTime + elapsedSec * state.playbackRate;
  if (state.videoDuration && state.videoDuration > 0) {
    return Math.min(Math.max(0, projected), state.videoDuration);
  }
  return Math.max(0, projected);
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function detectClientDevice(): string {
  const ua = navigator.userAgent || '';
  // Modern iPadOS reports as Macintosh with touch points.
  const isIPadOS =
    /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  if (isIPadOS) return 'iPad';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Laptop';
  if (/Mac OS X/i.test(ua)) return 'Mac';
  return 'Device';
}

export interface DriftAdjustment {
  driftMs: number;
  action: 'none' | 'rate' | 'seek';
  nextRate: number;
  targetTime: number;
}

/**
 * Decides how to reconcile the local `<video>` element against the NTP target time.
 * - Under 45ms: do nothing (inaudible, visually locked).
 * - 45ms to 600ms: smooth proportional playbackRate nudge (no audio pop!).
 * - Above 600ms: hard seek directly to the target timestamp.
 */
export function evaluateDrift(
  currentTime: number,
  targetTime: number,
  baseRate: number
): DriftAdjustment {
  const driftSec = currentTime - targetTime;
  const absDrift = Math.abs(driftSec);
  const driftMs = Math.round(driftSec * 1000);

  if (absDrift < 0.045) {
    return { driftMs, action: 'none', nextRate: baseRate, targetTime };
  }

  if (absDrift >= 0.6) {
    return { driftMs, action: 'seek', nextRate: baseRate, targetTime };
  }

  const nudge = Math.min(0.06, absDrift * 0.25);
  const factor = driftSec > 0 ? 1 - nudge : 1 + nudge;
  const nextRate = Math.max(0.5, Math.min(2.5, Number((baseRate * factor).toFixed(3))));
  return { driftMs, action: 'rate', nextRate, targetTime };
}
