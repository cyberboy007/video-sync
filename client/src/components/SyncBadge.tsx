import { useEffect, useRef, useState } from 'react';
import type { ConnectionStatus, NtpSnapshot } from '../types';

interface SyncBadgeProps {
  connectionStatus: ConnectionStatus;
  ntp: NtpSnapshot;
  driftMs: number | null;
  onForceResync: () => void;
}

export function SyncBadge({
  connectionStatus,
  ntp,
  driftMs,
  onForceResync,
}: SyncBadgeProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    return () => document.removeEventListener('pointerdown', handleOutside);
  }, [open]);

  const absDrift = driftMs === null ? 0 : Math.abs(driftMs);
  const isHealthy =
    connectionStatus === 'connected' && ntp.synced && ntp.rttMs < 180 && absDrift < 200;
  const dotClass =
    connectionStatus !== 'connected'
      ? 'dot-error'
      : isHealthy
        ? 'dot-good'
        : 'dot-warn';

  const statusLabel =
    connectionStatus !== 'connected'
      ? connectionStatus === 'reconnecting'
        ? 'Reconnecting'
        : 'Offline'
      : !ntp.synced
        ? 'Syncing…'
        : driftMs !== null
          ? `Δ ${Math.round(absDrift)}ms`
          : `RTT ${Math.round(ntp.rttMs)}ms`;

  return (
    <div className="sync-badge-wrap" ref={rootRef}>
      <button
        type="button"
        className="sync-badge"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title="NTP clock sync details"
      >
        <span className={`status-dot ${dotClass}`} />
        <span className="sync-badge-text">{statusLabel}</span>
      </button>

      {open && (
        <div className="sync-popover" role="dialog" aria-label="NTP sync details">
          <div className="sync-popover-title">NTP Clock Sync</div>
          <div className="sync-metric-row">
            <span>Status</span>
            <strong className="capitalize">{connectionStatus}</strong>
          </div>
          <div className="sync-metric-row">
            <span>Clock offset</span>
            <strong className="mono">
              {ntp.synced
                ? `${ntp.offsetMs >= 0 ? '+' : ''}${ntp.offsetMs.toFixed(1)} ms`
                : '—'}
            </strong>
          </div>
          <div className="sync-metric-row">
            <span>Round-trip (RTT)</span>
            <strong className="mono">
              {ntp.synced ? `${ntp.rttMs.toFixed(1)} ms` : '—'}
            </strong>
          </div>
          <div className="sync-metric-row">
            <span>Video drift</span>
            <strong className="mono">
              {driftMs !== null
                ? `${driftMs >= 0 ? '+' : ''}${Math.round(driftMs)} ms`
                : '—'}
            </strong>
          </div>
          <div className="sync-metric-row">
            <span>NTP samples</span>
            <strong className="mono">{ntp.samples}</strong>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-full btn-sm"
            onClick={() => {
              onForceResync();
              setOpen(false);
            }}
          >
            Re-sync Clock Now
          </button>
        </div>
      )}
    </div>
  );
}
