import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AudioTrack,
  MoviPlayer as MoviPlayerType,
  SubtitleCue,
  SubtitleTrack,
} from 'movi-player/element/slim';
import {
  checkMoviSupport,
  formatSubtitleText,
  loadMoviEngine,
  shouldPreferMoviEngine,
} from '../lib/moviLoader';
import type { NtpClock } from '../lib/ntp';
import { computeTargetMediaTime, evaluateDrift, formatTime } from '../lib/syncEngine';
import {
  DEFAULT_EMOJIS,
  PLAYBACK_RATES,
  type FloatingEmoji,
  type RoomState,
} from '../types';
import { FloatingEmojiLayer } from './EmojiBar';

type EngineMode = 'native' | 'movi';

interface MediaHandle {
  isReady: () => boolean;
  isPaused: () => boolean;
  isSeeking: () => boolean;
  getCurrentTime: () => number;
  getDuration: () => number;
  setCurrentTime: (sec: number) => void;
  getPlaybackRate: () => number;
  setPlaybackRate: (rate: number) => void;
  play: () => Promise<void>;
  pause: () => void;
}

interface VideoPlayerProps {
  videoSrc: string;
  selectedFile: File | null;
  videoLabel: string;
  roomState: RoomState | null;
  ntpClockRef: React.RefObject<NtpClock>;
  floatingEmojis: FloatingEmoji[];
  noticeText: string | null;
  onPlay: (mediaTime: number) => void;
  onPause: (mediaTime: number) => void;
  onSeek: (mediaTime: number) => void;
  onRateChange: (rate: number) => void;
  onSendEmoji: (emoji: string, mediaTime: number) => void;
  onForceResync: () => void;
  onMediaLoaded: (duration: number) => void;
  onBufferingChange: (buffering: boolean) => void;
  onDriftSample: (driftMs: number | null) => void;
  onVideoError: (message: string) => void;
  onChangeVideoClick: () => void;
  emptySlot: React.ReactNode;
}

export function VideoPlayer({
  videoSrc,
  selectedFile,
  videoLabel,
  roomState,
  ntpClockRef,
  floatingEmojis,
  noticeText,
  onPlay,
  onPause,
  onSeek,
  onRateChange,
  onSendEmoji,
  onForceResync,
  onMediaLoaded,
  onBufferingChange,
  onDriftSample,
  onVideoError,
  onChangeVideoClick,
  emptySlot,
}: VideoPlayerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const moviRef = useRef<MoviPlayerType | null>(null);
  const moviDurationRef = useRef(0);
  const moviRateRef = useRef(1);
  const moviPausedRef = useRef(true);
  const moviReadyRef = useRef(false);
  const moviSeekingRef = useRef(false);
  const scrubRef = useRef<HTMLDivElement>(null);
  const scheduledPlayTimerRef = useRef<number | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubPreviewRef = useRef<number | null>(null);
  const localEndedSentSeqRef = useRef<number | null>(null);
  const activeSubtitleCueRef = useRef<SubtitleCue | null>(null);

  const [forcedMoviForKey, setForcedMoviForKey] = useState<string | null>(null);
  const [moviLoading, setMoviLoading] = useState(false);
  const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [selectedAudioId, setSelectedAudioId] = useState<number | null>(null);
  const [selectedSubtitleId, setSelectedSubtitleId] = useState<number | null>(null);
  const [activeSubtitleText, setActiveSubtitleText] = useState<string>('');
  const [tracksOpen, setTracksOpen] = useState(false);

  const [duration, setDuration] = useState(0);
  const [displayTime, setDisplayTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [scrubPreview, setScrubPreview] = useState<number | null>(null);
  const [isBuffering, setIsBuffering] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [volume, setVolume] = useState(() => {
    const saved = Number(localStorage.getItem('videosync:volume'));
    return Number.isFinite(saved) && saved >= 0 && saved <= 1 ? saved : 1;
  });
  const [muted, setMuted] = useState(() => localStorage.getItem('videosync:muted') === '1');
  const [speedOpen, setSpeedOpen] = useState(false);

  const hasMedia = Boolean(videoSrc || selectedFile);
  const isPlaying = roomState?.isPlaying ?? false;
  const activeRate = roomState?.playbackRate ?? 1;
  const mediaKey = selectedFile
    ? `${selectedFile.name}:${selectedFile.size}:${selectedFile.lastModified}`
    : videoSrc;
  const isSpecialContainer = shouldPreferMoviEngine(
    selectedFile?.name || videoLabel || videoSrc
  );
  const moviSupported = hasMedia ? checkMoviSupport().ok : false;
  const engineMode: EngineMode =
    hasMedia && moviSupported && (isSpecialContainer || forcedMoviForKey === mediaKey)
      ? 'movi'
      : 'native';

  const roomStateRef = useRef(roomState);
  const engineModeRef = useRef<EngineMode>(engineMode);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  roomStateRef.current = roomState;
  engineModeRef.current = engineMode;
  volumeRef.current = volume;
  mutedRef.current = muted;

  const clearScheduledPlay = useCallback(() => {
    if (scheduledPlayTimerRef.current !== null) {
      window.clearTimeout(scheduledPlayTimerRef.current);
      scheduledPlayTimerRef.current = null;
    }
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
    }
    if (roomStateRef.current?.isPlaying && hasMedia) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        if (!isScrubbingRef.current && !speedOpen && !tracksOpen) {
          setControlsVisible(false);
        }
      }, 3200);
    }
  }, [hasMedia, speedOpen, tracksOpen]);

  // Unified handle over either native `<video>` or headless `MoviPlayer`.
  const getMediaHandle = useCallback((): MediaHandle | null => {
    if (engineModeRef.current === 'movi') {
      const player = moviRef.current;
      if (!player) return null;
      return {
        isReady: () => moviReadyRef.current,
        isPaused: () => moviPausedRef.current,
        isSeeking: () => moviSeekingRef.current,
        getCurrentTime: () => {
          const t = player.getCurrentTime();
          return Number.isFinite(t) ? t : 0;
        },
        getDuration: () => moviDurationRef.current,
        setCurrentTime: (sec: number) => {
          activeSubtitleCueRef.current = null;
          setActiveSubtitleText('');
          void player.seek(sec);
        },
        getPlaybackRate: () => moviRateRef.current,
        setPlaybackRate: (rate: number) => {
          moviRateRef.current = rate;
          player.setPlaybackRate(rate);
        },
        play: async () => {
          await player.play();
          moviPausedRef.current = false;
        },
        pause: () => {
          player.pause();
          moviPausedRef.current = true;
        },
      };
    }

    const video = videoRef.current;
    if (!video) return null;
    return {
      isReady: () => video.readyState >= 1,
      isPaused: () => video.paused,
      isSeeking: () => video.seeking,
      getCurrentTime: () => (Number.isFinite(video.currentTime) ? video.currentTime : 0),
      getDuration: () => (Number.isFinite(video.duration) ? video.duration : 0),
      setCurrentTime: (sec: number) => {
        video.currentTime = sec;
      },
      getPlaybackRate: () => video.playbackRate,
      setPlaybackRate: (rate: number) => {
        video.playbackRate = rate;
      },
      play: async () => {
        await video.play();
      },
      pause: () => {
        video.pause();
      },
    };
  }, []);

  const attemptPlay = useCallback(async () => {
    const media = getMediaHandle();
    if (!media || !media.isReady()) return;
    try {
      await media.play();
      setAutoplayBlocked(false);
    } catch (err: any) {
      if (err?.name === 'NotAllowedError' || /gesture|interact|play/i.test(String(err?.message || ''))) {
        setAutoplayBlocked(true);
      }
    }
  }, [getMediaHandle]);

  const applyRoomState = useCallback(
    (state: RoomState) => {
      const media = getMediaHandle();
      if (!media || !media.isReady()) return;

      clearScheduledPlay();
      const now = ntpClockRef.current.serverNow();

      if (!state.isPlaying) {
        media.pause();
        media.setPlaybackRate(state.playbackRate);
        const target = computeTargetMediaTime(state, now);
        if (Math.abs(media.getCurrentTime() - target) > 0.08) {
          media.setCurrentTime(target);
        }
        setDisplayTime(target);
        setAutoplayBlocked(false);
        onDriftSample(0);
        return;
      }

      const startInMs = state.anchorServerTime - now;
      media.setPlaybackRate(state.playbackRate);

      if (startInMs > 30) {
        media.pause();
        const anchorTarget = Math.max(0, state.anchorMediaTime);
        if (Math.abs(media.getCurrentTime() - anchorTarget) > 0.05) {
          media.setCurrentTime(anchorTarget);
        }
        setDisplayTime(anchorTarget);

        scheduledPlayTimerRef.current = window.setTimeout(() => {
          scheduledPlayTimerRef.current = null;
          const latest = roomStateRef.current;
          const activeMedia = getMediaHandle();
          if (!latest || !latest.isPlaying || !activeMedia) return;
          const nowAfterWait = ntpClockRef.current.serverNow();
          const projected = computeTargetMediaTime(latest, nowAfterWait);
          if (Math.abs(activeMedia.getCurrentTime() - projected) > 0.2) {
            activeMedia.setCurrentTime(projected);
          }
          void attemptPlay();
        }, Math.min(startInMs, 5000));
      } else {
        const target = computeTargetMediaTime(state, now);
        if (Math.abs(media.getCurrentTime() - target) > 0.22) {
          media.setCurrentTime(target);
        }
        setDisplayTime(target);
        if (media.isPaused()) {
          void attemptPlay();
        }
      }
    },
    [attemptPlay, clearScheduledPlay, getMediaHandle, ntpClockRef, onDriftSample]
  );

  // Reset per-source UI state.
  useEffect(() => {
    clearScheduledPlay();
    setDuration(0);
    setDisplayTime(0);
    setBufferedEnd(0);
    setAutoplayBlocked(false);
    setIsBuffering(false);
    setAudioTracks([]);
    setSubtitleTracks([]);
    setSelectedAudioId(null);
    setSelectedSubtitleId(null);
    setActiveSubtitleText('');
    activeSubtitleCueRef.current = null;
    setTracksOpen(false);
    onDriftSample(null);
  }, [videoSrc, selectedFile, engineMode, clearScheduledPlay, onDriftSample]);

  // Keep volume & mute synced to active engine (always local per device).
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.volume = volume;
      video.muted = muted;
    }
    const movi = moviRef.current;
    if (movi) {
      movi.setVolume(volume);
      movi.setMuted(muted);
    }
  }, [volume, muted, videoSrc, engineMode]);

  // Mount & manage headless MoviPlayer when in `movi` mode.
  useEffect(() => {
    if (engineMode !== 'movi' || !hasMedia) return;

    let cancelled = false;
    let instance: MoviPlayerType | null = null;
    moviReadyRef.current = false;
    moviPausedRef.current = true;
    moviSeekingRef.current = false;
    moviDurationRef.current = 0;
    moviRateRef.current = 1;

    const boot = async () => {
      const support = checkMoviSupport();
      if (!support.ok) {
        onVideoError(support.reason || 'Movi Player is unavailable in this browser.');
        setMoviLoading(false);
        return;
      }
      const canvas = canvasRef.current;
      if (!canvas) return;

      setMoviLoading(true);
      try {
        const { MoviPlayer } = await loadMoviEngine();
        if (cancelled) return;

        instance = new MoviPlayer({
          source: selectedFile
            ? { type: 'file', file: selectedFile }
            : { type: 'url', url: videoSrc },
          renderer: 'canvas',
          canvas,
        });
        moviRef.current = instance;

        const refreshTracks = () => {
          if (!instance || cancelled) return;
          const aTracks = instance.getAudioTracks();
          const sTracks = instance.getSubtitleTracks();
          setAudioTracks(aTracks);
          setSubtitleTracks(sTracks);
          setSelectedAudioId((prev) =>
            prev !== null && aTracks.some((t) => t.id === prev)
              ? prev
              : (aTracks[0]?.id ?? null)
          );
        };

        instance.on('timeUpdate', (t: number) => {
          if (cancelled || !Number.isFinite(t)) return;
          if (!isScrubbingRef.current) {
            setDisplayTime(t);
          }
          const cue = activeSubtitleCueRef.current;
          if (cue && (t > cue.end + 0.1 || t < cue.start - 0.5)) {
            activeSubtitleCueRef.current = null;
            setActiveSubtitleText('');
          }
        });

        instance.on('durationChange', (d: number) => {
          if (cancelled || !Number.isFinite(d) || d <= 0) return;
          moviDurationRef.current = d;
          setDuration(d);
          onMediaLoaded(d);
        });

        instance.on('tracksChange', () => {
          refreshTracks();
        });

        instance.on('subtitle', (cue: SubtitleCue) => {
          if (cancelled) return;
          activeSubtitleCueRef.current = cue;
          if (cue.text) {
            setActiveSubtitleText(formatSubtitleText(cue.text));
          } else {
            setActiveSubtitleText('');
          }
        });

        instance.on('stateChange', (st) => {
          if (cancelled) return;
          if (st === 'playing') {
            moviPausedRef.current = false;
            moviSeekingRef.current = false;
            setIsBuffering(false);
            setAutoplayBlocked(false);
            onBufferingChange(false);
          } else if (st === 'paused' || st === 'ready') {
            moviPausedRef.current = true;
            moviSeekingRef.current = false;
            setIsBuffering(false);
            onBufferingChange(false);
          } else if (st === 'buffering') {
            setIsBuffering(true);
            onBufferingChange(true);
          } else if (st === 'seeking') {
            moviSeekingRef.current = true;
          } else if (st === 'ended') {
            moviPausedRef.current = true;
            const state = roomStateRef.current;
            if (state?.isPlaying && localEndedSentSeqRef.current !== state.seq) {
              localEndedSentSeqRef.current = state.seq;
              onPause(moviDurationRef.current || 0);
            }
          }
        });

        instance.on('filerevoked', () => {
          if (cancelled) return;
          onVideoError(
            'Mobile Safari cleared access to the local file after going to the background. Tap Change Video to re-select it.'
          );
        });

        instance.on('error', (err: Error) => {
          if (cancelled) return;
          console.error('[MoviPlayer]', err);
          onVideoError(
            `Movi Player error: ${err?.message || 'Could not decode this file.'}`
          );
        });

        await instance.load();
        if (cancelled) return;

        instance.setVolume(volumeRef.current);
        instance.setMuted(mutedRef.current);
        moviReadyRef.current = true;

        const dur = instance.getDuration();
        if (Number.isFinite(dur) && dur > 0) {
          moviDurationRef.current = dur;
          setDuration(dur);
          onMediaLoaded(dur);
        }
        refreshTracks();
        setMoviLoading(false);

        if (roomStateRef.current) {
          applyRoomState(roomStateRef.current);
        }
      } catch (err: any) {
        if (cancelled) return;
        setMoviLoading(false);
        onVideoError(
          err?.message || 'Failed to start Movi Player for this video format.'
        );
      }
    };

    void boot();

    return () => {
      cancelled = true;
      moviReadyRef.current = false;
      if (moviRef.current) {
        try {
          moviRef.current.destroy();
        } catch {
          // noop
        }
        moviRef.current = null;
      }
    };
  }, [
    engineMode,
    hasMedia,
    selectedFile,
    videoSrc,
    applyRoomState,
    onBufferingChange,
    onMediaLoaded,
    onPause,
    onVideoError,
  ]);

  useEffect(() => {
    if (!isPlaying) {
      setControlsVisible(true);
      if (hideControlsTimerRef.current !== null) {
        window.clearTimeout(hideControlsTimerRef.current);
      }
    } else {
      revealControls();
    }
  }, [isPlaying, revealControls]);

  useEffect(() => {
    if (!roomState || !hasMedia) return;
    applyRoomState(roomState);
    return clearScheduledPlay;
  }, [roomState, hasMedia, applyRoomState, clearScheduledPlay]);

  // Continuous NTP drift correction loop (works identically for native & MoviPlayer).
  useEffect(() => {
    if (!hasMedia || !roomState?.isPlaying) return;

    const timer = window.setInterval(() => {
      const media = getMediaHandle();
      const state = roomStateRef.current;
      if (!media || !state || !state.isPlaying || !media.isReady()) return;
      if (scheduledPlayTimerRef.current !== null || isScrubbingRef.current) return;
      if (autoplayBlocked || media.isPaused() || media.isSeeking()) return;

      const now = ntpClockRef.current.serverNow();
      if (now < state.anchorServerTime) return;

      const target = computeTargetMediaTime(state, now);
      if (duration > 0 && target >= duration - 0.15) return;

      const adjustment = evaluateDrift(media.getCurrentTime(), target, state.playbackRate);
      onDriftSample(adjustment.driftMs);

      if (adjustment.action === 'seek') {
        media.setCurrentTime(adjustment.targetTime);
        media.setPlaybackRate(state.playbackRate);
      } else if (adjustment.action === 'rate') {
        if (Math.abs(media.getPlaybackRate() - adjustment.nextRate) > 0.005) {
          media.setPlaybackRate(adjustment.nextRate);
        }
      } else if (Math.abs(media.getPlaybackRate() - state.playbackRate) > 0.005) {
        media.setPlaybackRate(state.playbackRate);
      }
    }, 450);

    return () => window.clearInterval(timer);
  }, [hasMedia, roomState?.isPlaying, autoplayBlocked, duration, getMediaHandle, ntpClockRef, onDriftSample]);

  // Fullscreen listener (desktop + iPad/iPhone)
  useEffect(() => {
    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setIsFullscreen(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const stage = stageRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void })
      | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    if (pseudoFullscreen) {
      setPseudoFullscreen(false);
      return;
    }

    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) await doc.exitFullscreen().catch(() => {});
      else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      return;
    }

    if (!stage) return;
    try {
      if (stage.requestFullscreen) {
        await stage.requestFullscreen();
        return;
      }
      if (stage.webkitRequestFullscreen) {
        await stage.webkitRequestFullscreen();
        return;
      }
    } catch {
      // Fall back to viewport fullscreen on iOS Safari.
    }
    setPseudoFullscreen(true);
  }, [pseudoFullscreen]);

  const currentPlaybackTime = useCallback(() => {
    const media = getMediaHandle();
    if (media && hasMedia) {
      return media.getCurrentTime();
    }
    if (roomStateRef.current) {
      return computeTargetMediaTime(roomStateRef.current, ntpClockRef.current.serverNow());
    }
    return 0;
  }, [getMediaHandle, hasMedia, ntpClockRef]);

  const handleTogglePlay = useCallback(() => {
    revealControls();
    const state = roomStateRef.current;
    if (!state) return;
    const t = currentPlaybackTime();
    if (state.isPlaying) {
      if (autoplayBlocked) {
        const target = computeTargetMediaTime(state, ntpClockRef.current.serverNow());
        const media = getMediaHandle();
        if (media) {
          media.setCurrentTime(target);
          void attemptPlay();
        }
        return;
      }
      onPause(t);
    } else {
      // Unlock HTML5 media / Web Audio synchronously inside the tap gesture on iOS.
      const media = getMediaHandle();
      if (media && media.isReady()) {
        media
          .play()
          .then(() => {
            setAutoplayBlocked(false);
            if (!roomStateRef.current?.isPlaying) {
              media.pause();
            }
          })
          .catch(() => {});
      }
      onPlay(t);
    }
  }, [
    attemptPlay,
    autoplayBlocked,
    currentPlaybackTime,
    getMediaHandle,
    ntpClockRef,
    onPause,
    onPlay,
    revealControls,
  ]);

  const handleSkip = useCallback(
    (deltaSec: number) => {
      revealControls();
      const base = currentPlaybackTime();
      const maxDur = duration || roomStateRef.current?.videoDuration || Infinity;
      const next = Math.max(0, Math.min(maxDur, base + deltaSec));
      setDisplayTime(next);
      onSeek(next);
    },
    [currentPlaybackTime, duration, onSeek, revealControls]
  );

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      localStorage.setItem('videosync:muted', next ? '1' : '0');
      return next;
    });
  }, []);

  const handleVolumeChange = useCallback((val: number) => {
    setVolume(val);
    localStorage.setItem('videosync:volume', String(val));
    if (val > 0) {
      setMuted(false);
      localStorage.setItem('videosync:muted', '0');
    }
  }, []);

  const handleSwitchToMovi = useCallback(() => {
    const support = checkMoviSupport();
    if (!support.ok) {
      onVideoError(support.reason || 'Movi Player requires HTTPS + WebCodecs.');
      return;
    }
    setForcedMoviForKey(mediaKey);
  }, [mediaKey, onVideoError]);

  const handleSelectAudioTrack = (trackId: number) => {
    const player = moviRef.current;
    if (!player) return;
    if (player.selectAudioTrack(trackId)) {
      setSelectedAudioId(trackId);
    }
  };

  const handleSelectSubtitleTrack = async (trackId: number | null) => {
    const player = moviRef.current;
    if (!player) return;
    activeSubtitleCueRef.current = null;
    setActiveSubtitleText('');
    await player.selectSubtitleTrack(trackId);
    setSelectedSubtitleId(trackId);
  };

  // Keyboard shortcuts (laptop)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
        if (!hasMedia) return;
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        if (!hasMedia) return;
        e.preventDefault();
        handleSkip(-10);
      } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
        if (!hasMedia) return;
        e.preventDefault();
        handleSkip(10);
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleMute();
      } else if (e.key.toLowerCase() === 'f') {
        if (!hasMedia) return;
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === 'Escape' && pseudoFullscreen) {
        setPseudoFullscreen(false);
      } else if (e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        const emoji = DEFAULT_EMOJIS[idx];
        if (emoji) {
          e.preventDefault();
          onSendEmoji(emoji, currentPlaybackTime());
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentPlaybackTime,
    handleSkip,
    handleTogglePlay,
    hasMedia,
    onSendEmoji,
    pseudoFullscreen,
    toggleFullscreen,
    toggleMute,
  ]);

  // Pointer scrubbing (works identically on mouse and iPad/iPhone touch)
  const calcScrubTime = (clientX: number) => {
    const el = scrubRef.current;
    if (!el || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * duration;
  };

  const onScrubPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    isScrubbingRef.current = true;
    const next = calcScrubTime(e.clientX);
    scrubPreviewRef.current = next;
    setScrubPreview(next);
    revealControls();
  };

  const onScrubPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRef.current) return;
    const next = calcScrubTime(e.clientX);
    scrubPreviewRef.current = next;
    setScrubPreview(next);
  };

  const finishScrub = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!isScrubbingRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const targetTime = scrubPreviewRef.current;
    isScrubbingRef.current = false;
    scrubPreviewRef.current = null;
    setScrubPreview(null);
    if (commit && targetTime !== null) {
      setDisplayTime(targetTime);
      onSeek(targetTime);
    }
  };

  const effectiveTime = scrubPreview !== null ? scrubPreview : displayTime;
  const progressPct = duration > 0 ? Math.min(100, (effectiveTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const fsActive = isFullscreen || pseudoFullscreen;
  const hasTrackChoices =
    engineMode === 'movi' && (audioTracks.length > 1 || subtitleTracks.length > 0);

  return (
    <div
      ref={stageRef}
      className={`player-stage${fsActive ? ' is-fullscreen' : ''}${pseudoFullscreen ? ' is-pseudo-fs' : ''}${!controlsVisible && isPlaying ? ' hide-cursor' : ''}`}
      onPointerMove={revealControls}
    >
      {!hasMedia ? (
        <div className="player-empty">
          {emptySlot}
          <FloatingEmojiLayer items={floatingEmojis} />
        </div>
      ) : (
        <>
          {engineMode === 'movi' ? (
            <canvas
              ref={canvasRef}
              className="player-video"
              onClick={revealControls}
              onDoubleClick={() => void toggleFullscreen()}
            />
          ) : (
            <video
              ref={videoRef}
              className="player-video"
              src={videoSrc}
              playsInline
              preload="auto"
              onClick={revealControls}
              onDoubleClick={() => void toggleFullscreen()}
              onLoadedMetadata={(e) => {
                const video = e.currentTarget;
                const dur = Number.isFinite(video.duration) ? video.duration : 0;
                setDuration(dur);
                if (dur > 0) onMediaLoaded(dur);
                if (roomStateRef.current) applyRoomState(roomStateRef.current);
              }}
              onCanPlay={() => {
                setIsBuffering(false);
                onBufferingChange(false);
                if (
                  roomStateRef.current?.isPlaying &&
                  videoRef.current?.paused &&
                  scheduledPlayTimerRef.current === null &&
                  !autoplayBlocked
                ) {
                  applyRoomState(roomStateRef.current);
                }
              }}
              onWaiting={() => {
                setIsBuffering(true);
                onBufferingChange(true);
              }}
              onPlaying={() => {
                setIsBuffering(false);
                setAutoplayBlocked(false);
                onBufferingChange(false);
              }}
              onTimeUpdate={(e) => {
                if (!isScrubbingRef.current) {
                  setDisplayTime(e.currentTarget.currentTime);
                }
              }}
              onProgress={(e) => {
                const buf = e.currentTarget.buffered;
                if (buf.length > 0) {
                  setBufferedEnd(buf.end(buf.length - 1));
                }
              }}
              onEnded={(e) => {
                const state = roomStateRef.current;
                if (state?.isPlaying && localEndedSentSeqRef.current !== state.seq) {
                  localEndedSentSeqRef.current = state.seq;
                  onPause(e.currentTarget.duration || 0);
                }
              }}
              onError={() => {
                const support = checkMoviSupport();
                if (support.ok) {
                  setForcedMoviForKey(mediaKey);
                } else {
                  onVideoError(
                    support.reason ||
                      'This browser cannot play this video format natively. Try MP4 (H.264 + AAC) or open over HTTPS.'
                  );
                }
              }}
            />
          )}

          {/* Embedded subtitle text overlay (Movi Player) */}
          {activeSubtitleText && (
            <div className={`subtitle-overlay${controlsVisible ? ' lifted' : ''}`}>
              {activeSubtitleText}
            </div>
          )}

          {/* Top overlay with file info, engine badge & quick switch */}
          <div className={`player-topbar${controlsVisible ? ' visible' : ''}`}>
            <div className="player-file-pill" title={videoLabel}>
              <span className={`status-dot ${isPlaying ? 'dot-good' : 'dot-idle'}`} />
              <span className="truncate">{videoLabel}</span>
              {engineMode === 'movi' && <span className="engine-tag">MKV</span>}
            </div>
            <div className="player-topbar-actions">
              {engineMode === 'native' && isSpecialContainer && (
                <button
                  type="button"
                  className="chip-btn"
                  onClick={handleSwitchToMovi}
                  title="No audio or glitchy MKV playback? Switch to built-in Movi Player"
                >
                  Use MKV Engine
                </button>
              )}
              <button
                type="button"
                className="chip-btn"
                onClick={onForceResync}
                title="Re-sync NTP clock & jump to room time"
              >
                Sync Now
              </button>
              <button
                type="button"
                className="chip-btn"
                onClick={onChangeVideoClick}
              >
                Change Video
              </button>
            </div>
          </div>

          {/* Ephemeral room toast */}
          {noticeText && (
            <div className="player-toast" role="status">
              {noticeText}
            </div>
          )}

          {/* Center status overlays */}
          {(moviLoading || (isBuffering && !autoplayBlocked)) && (
            <div className="player-center-overlay pointer-events-none">
              <div className="spinner" />
              <span>{moviLoading ? 'Loading MKV engine…' : 'Buffering…'}</span>
            </div>
          )}

          {autoplayBlocked && !moviLoading && (
            <div className="player-center-overlay">
              <button
                type="button"
                className="unlock-btn"
                onClick={() => {
                  const state = roomStateRef.current;
                  const media = getMediaHandle();
                  if (media && state) {
                    const target = computeTargetMediaTime(state, ntpClockRef.current.serverNow());
                    media.setCurrentTime(target);
                  }
                  void attemptPlay();
                }}
              >
                <PlayIcon />
                <span>Tap to Unlock &amp; Sync Play</span>
              </button>
            </div>
          )}

          {/* Floating emojis stay above video & controls even in fullscreen */}
          <FloatingEmojiLayer items={floatingEmojis} />

          {/* Custom cross-device controls bar */}
          <div className={`player-controls${controlsVisible ? ' visible' : ''}`}>
            <div
              ref={scrubRef}
              className="scrubber"
              role="slider"
              aria-label="Video timeline"
              aria-valuemin={0}
              aria-valuemax={Math.floor(duration)}
              aria-valuenow={Math.floor(effectiveTime)}
              onPointerDown={onScrubPointerDown}
              onPointerMove={onScrubPointerMove}
              onPointerUp={(e) => finishScrub(e, true)}
              onPointerCancel={(e) => finishScrub(e, false)}
            >
              <div className="scrubber-track">
                <div className="scrubber-buffer" style={{ width: `${bufferedPct}%` }} />
                <div className="scrubber-fill" style={{ width: `${progressPct}%` }} />
                <div className="scrubber-thumb" style={{ left: `${progressPct}%` }} />
              </div>
              {scrubPreview !== null && (
                <div className="scrubber-tooltip" style={{ left: `${progressPct}%` }}>
                  {formatTime(scrubPreview)}
                </div>
              )}
            </div>

            <div className="controls-row">
              <div className="controls-left">
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={() => handleSkip(-10)}
                  aria-label="Back 10 seconds"
                  title="Back 10s (←)"
                >
                  <SkipBackIcon />
                </button>

                <button
                  type="button"
                  className="ctrl-btn ctrl-play"
                  onClick={handleTogglePlay}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                >
                  {isPlaying && !autoplayBlocked ? <PauseIcon /> : <PlayIcon />}
                </button>

                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={() => handleSkip(10)}
                  aria-label="Forward 10 seconds"
                  title="Forward 10s (→)"
                >
                  <SkipForwardIcon />
                </button>

                <div className="time-readout mono">
                  <span>{formatTime(effectiveTime)}</span>
                  <span className="time-sep">/</span>
                  <span className="time-dur">{formatTime(duration)}</span>
                </div>
              </div>

              <div className="controls-right">
                {fsActive && (
                  <div className="fs-emoji-strip">
                    {DEFAULT_EMOJIS.slice(0, 6).map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        className="fs-emoji-btn"
                        onClick={() => onSendEmoji(emoji, currentPlaybackTime())}
                        aria-label={`Send ${emoji}`}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                )}

                {hasTrackChoices && (
                  <div className="speed-menu-wrap">
                    <button
                      type="button"
                      className="ctrl-btn ctrl-text"
                      onClick={() => {
                        setTracksOpen((v) => !v);
                        setSpeedOpen(false);
                      }}
                      aria-label="Audio and subtitle tracks"
                      title="Audio & Subtitles"
                    >
                      CC
                    </button>
                    {tracksOpen && (
                      <div className="tracks-popover">
                        {audioTracks.length > 1 && (
                          <div className="tracks-group">
                            <div className="tracks-label">Audio</div>
                            {audioTracks.map((track, idx) => (
                              <button
                                key={track.id}
                                type="button"
                                className={`speed-option track-option${selectedAudioId === track.id ? ' active' : ''}`}
                                onClick={() => handleSelectAudioTrack(track.id)}
                              >
                                {formatTrackLabel(track, `Audio ${idx + 1}`)}
                              </button>
                            ))}
                          </div>
                        )}
                        {subtitleTracks.length > 0 && (
                          <div className="tracks-group">
                            <div className="tracks-label">Subtitles</div>
                            <button
                              type="button"
                              className={`speed-option track-option${selectedSubtitleId === null ? ' active' : ''}`}
                              onClick={() => void handleSelectSubtitleTrack(null)}
                            >
                              Off
                            </button>
                            {subtitleTracks.map((track, idx) => (
                              <button
                                key={track.id}
                                type="button"
                                className={`speed-option track-option${selectedSubtitleId === track.id ? ' active' : ''}`}
                                onClick={() => void handleSelectSubtitleTrack(track.id)}
                              >
                                {formatTrackLabel(track, `Subtitle ${idx + 1}`)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="speed-menu-wrap">
                  <button
                    type="button"
                    className="ctrl-btn ctrl-text"
                    onClick={() => {
                      setSpeedOpen((v) => !v);
                      setTracksOpen(false);
                    }}
                    aria-label="Playback speed"
                  >
                    {activeRate}x
                  </button>
                  {speedOpen && (
                    <div className="speed-popover">
                      {PLAYBACK_RATES.map((rate) => (
                        <button
                          key={rate}
                          type="button"
                          className={`speed-option${activeRate === rate ? ' active' : ''}`}
                          onClick={() => {
                            onRateChange(rate);
                            setSpeedOpen(false);
                          }}
                        >
                          {rate}x
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="volume-group">
                  <button
                    type="button"
                    className="ctrl-btn"
                    onClick={toggleMute}
                    aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
                    title="Mute local audio (M)"
                  >
                    {muted || volume === 0 ? <VolumeOffIcon /> : <VolumeOnIcon />}
                  </button>
                  <input
                    type="range"
                    className="volume-slider"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => handleVolumeChange(Number(e.target.value))}
                    aria-label="Local volume"
                  />
                </div>

                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={() => void toggleFullscreen()}
                  aria-label={fsActive ? 'Exit fullscreen' : 'Fullscreen'}
                  title="Fullscreen (F)"
                >
                  {fsActive ? <ExitFullscreenIcon /> : <FullscreenIcon />}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function formatTrackLabel(
  track: { label?: string; language?: string; codec: string },
  fallback: string
): string {
  const name = track.label || track.language?.toUpperCase() || fallback;
  return `${name} (${track.codec.toUpperCase()})`;
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <path d="M8 5.2v13.6a.8.8 0 0 0 1.22.68l10.6-6.8a.8.8 0 0 0 0-1.36L9.22 4.52A.8.8 0 0 0 8 5.2z" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <rect x="6" y="4.5" width="4.5" height="15" rx="1.2" />
      <rect x="13.5" y="4.5" width="4.5" height="15" rx="1.2" />
    </svg>
  );
}

function SkipBackIcon() {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <text x="12" y="15.2" textAnchor="middle" fill="currentColor" stroke="none" fontSize="7.6" fontWeight="700">10</text>
    </svg>
  );
}

function SkipForwardIcon() {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
      <text x="12" y="15.2" textAnchor="middle" fill="currentColor" stroke="none" fontSize="7.6" fontWeight="700">10</text>
    </svg>
  );
}

function VolumeOnIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5L6 9H3v6h3l5 4V5z" fill="currentColor" fillOpacity="0.2" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
      <path d="M18.8 5.5a9.2 9.2 0 0 1 0 13" />
    </svg>
  );
}

function VolumeOffIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5L6 9H3v6h3l5 4V5z" fill="currentColor" fillOpacity="0.2" />
      <path d="M21 9l-6 6" />
      <path d="M15 9l6 6" />
    </svg>
  );
}

function FullscreenIcon() {
  return (
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9V4h5" />
      <path d="M20 9V4h-5" />
      <path d="M4 15v5h5" />
      <path d="M20 15v5h-5" />
    </svg>
  );
}

function ExitFullscreenIcon() {
  return (
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4v5H4" />
      <path d="M15 4v5h5" />
      <path d="M9 20v-5H4" />
      <path d="M15 20v-5h5" />
    </svg>
  );
}
