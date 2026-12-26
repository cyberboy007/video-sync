import type { MoviPlayer as MoviPlayerType } from 'movi-player/element/slim';

const MOVI_EXTENSIONS = /\.(mkv|avi|flv|wmv|ts|m2ts|mts|vob|ogv|divx|rmvb)$/i;

export function shouldPreferMoviEngine(fileNameOrUrl: string): boolean {
  const clean = fileNameOrUrl.split('?')[0].split('#')[0];
  return MOVI_EXTENSIONS.test(clean);
}

export interface MoviSupport {
  ok: boolean;
  reason?: string;
}

export function checkMoviSupport(): MoviSupport {
  if (typeof window === 'undefined') {
    return { ok: false, reason: 'Browser environment required.' };
  }
  if (!window.isSecureContext) {
    return {
      ok: false,
      reason:
        'Enhanced MKV playback (Movi Player) requires HTTPS or localhost. It works automatically when deployed with Dokploy (HTTPS); on plain LAN HTTP, use an .mp4 file.',
    };
  }
  if (typeof window.VideoDecoder === 'undefined') {
    return {
      ok: false,
      reason:
        'This browser does not support WebCodecs (required for Movi Player). On iPhone/iPad use Safari 18+, or Chrome/Edge on Windows.',
    };
  }
  return { ok: true };
}

interface MoviEngineModule {
  MoviPlayer: typeof MoviPlayerType;
}

let cachedPromise: Promise<MoviEngineModule> | null = null;

/**
 * Dynamically imports movi-player's slim build, points its internal loader at
 * Vite's hashed movi.wasm URL via the `<movi-player wasmurl="...">` attribute,
 * and streaming-compiles the WASM once. Standard MP4 playback never loads it.
 */
export function loadMoviEngine(): Promise<MoviEngineModule> {
  if (!cachedPromise) {
    cachedPromise = (async () => {
      const [mod, wasmUrlMod] = await Promise.all([
        import('movi-player/element/slim'),
        import('movi-player/movi.wasm?url'),
      ]);
      const wasmUrl = new URL(wasmUrlMod.default, window.location.origin).href;
      // movi-player@0.4.1's slim build ignores `wasmBinary` and resolves the
      // WASM path from the internal URL set by `<movi-player wasmurl="...">`.
      const configEl = document.createElement('movi-player');
      configEl.setAttribute('wasmurl', wasmUrl);

      if (!mod.isWasmModuleLoaded()) {
        await mod.loadWasmModule();
      }
      return {
        MoviPlayer: mod.MoviPlayer,
      };
    })().catch((err) => {
      cachedPromise = null;
      throw err;
    });
  }
  return cachedPromise;
}

/**
 * Strips common ASS/SSA inline override tags (e.g. `{\an8}`, `{\i1}`) so embedded
 * subtitle cues display cleanly as plain text.
 */
export function formatSubtitleText(raw: string): string {
  return raw
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N|\\n/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
}
