import type { NtpSnapshot } from '../types';

interface NtpSample {
  offsetMs: number;
  rttMs: number;
  recordedAt: number;
}

/**
 * Classic four-timestamp NTP clock filter over WebSocket:
 *   t0: client monotonic send time (performance.now)
 *   t1: server monotonic epoch receive time
 *   t2: server monotonic epoch send time
 *   t3: client monotonic receive time (performance.now)
 *
 *   rtt    = (t3 - t0) - (t2 - t1)
 *   offset = ((t1 - t0) + (t2 - t3)) / 2
 *
 * Estimated server time at client monotonic instant `t` is: `t + offset`.
 * Using `performance.now()` avoids system clock jump glitches mid-movie.
 */
export class NtpClock {
  private samples: NtpSample[] = [];
  private offsetMs = 0;
  private bestRttMs = 0;
  private synced = false;
  private lastSyncedAt: number | null = null;
  private readonly maxSamples = 10;

  reset(): void {
    this.samples = [];
    this.offsetMs = 0;
    this.bestRttMs = 0;
    this.synced = false;
    this.lastSyncedAt = null;
  }

  seedFromServerNow(serverNow: number): void {
    if (this.synced || !Number.isFinite(serverNow)) return;
    this.offsetMs = serverNow - performance.now();
  }

  recordSample(t0: number, t1: number, t2: number, t3: number): NtpSnapshot {
    const rawRtt = t3 - t0 - (t2 - t1);
    const rttMs = Math.max(0, rawRtt);
    const offsetMs = (t1 - t0 + (t2 - t3)) / 2;

    if (!Number.isFinite(rttMs) || !Number.isFinite(offsetMs)) {
      return this.snapshot();
    }

    this.samples.push({ offsetMs, rttMs, recordedAt: Date.now() });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // NTP clock filter: keep the lowest-RTT half (up to 4 best samples) and take the median offset.
    const sortedByRtt = [...this.samples].sort((a, b) => a.rttMs - b.rttMs);
    const best = sortedByRtt.slice(0, Math.min(4, sortedByRtt.length));
    const offsets = best.map((s) => s.offsetMs).sort((a, b) => a - b);
    const mid = Math.floor(offsets.length / 2);
    const candidateOffset =
      offsets.length % 2 === 0 ? (offsets[mid - 1] + offsets[mid]) / 2 : offsets[mid];

    if (!this.synced || Math.abs(candidateOffset - this.offsetMs) > 60) {
      this.offsetMs = candidateOffset;
    } else {
      // Gentle exponential smoothing to avoid micro-jitter between sync intervals.
      this.offsetMs = this.offsetMs * 0.35 + candidateOffset * 0.65;
    }

    this.bestRttMs = best[0].rttMs;
    this.synced = true;
    this.lastSyncedAt = Date.now();
    return this.snapshot();
  }

  serverNow(): number {
    return performance.now() + this.offsetMs;
  }

  snapshot(): NtpSnapshot {
    return {
      offsetMs: this.offsetMs,
      rttMs: this.bestRttMs,
      samples: this.samples.length,
      synced: this.synced,
      lastSyncedAt: this.lastSyncedAt,
    };
  }
}
