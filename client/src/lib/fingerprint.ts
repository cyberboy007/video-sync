const INSTALL_ID_KEY = 'videosync:device_id';
let cachedFingerprint: string | null = null;

function getOrCreateInstallId(): string {
  try {
    const existing = localStorage.getItem(INSTALL_ID_KEY);
    if (existing && /^[a-z0-9-]{16,64}$/i.test(existing)) {
      return existing;
    }
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(INSTALL_ID_KEY, random);
    return random;
  } catch {
    return 'ephemeral';
  }
}

function getWebGLRendererHint(): string {
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return String(gl.getParameter(gl.RENDERER) || '');
    return `${gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || ''}|${gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || ''}`;
  } catch {
    return '';
  }
}

function fallbackHexHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  let h3 = 0x9e3779b9 ^ input.length;
  let h4 = 0x85ebca6b ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ ch, 2246822507);
    h4 = Math.imul(h4 ^ ch, 3266489909);
  }
  const mix = (x: number) =>
    (Math.imul(x ^ (x >>> 16), 2246822507) >>> 0).toString(16).padStart(8, '0');
  return `${mix(h1)}${mix(h2)}${mix(h3)}${mix(h4)}`;
}

/**
 * Generates a stable, privacy-friendly hex device identifier combining a
 * local install ID (so identical devices on the same Wi-Fi stay distinct) with
 * lightweight browser/hardware signals. Hashed client-side before sending.
 */
export async function getDeviceFingerprint(): Promise<string> {
  if (cachedFingerprint) return cachedFingerprint;

  const installId = getOrCreateInstallId();
  const tz =
    typeof Intl !== 'undefined'
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || ''
      : '';
  const nav = navigator as Navigator & { deviceMemory?: number };

  const raw = [
    installId,
    navigator.userAgent || '',
    navigator.language || '',
    navigator.platform || '',
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    String(window.devicePixelRatio || 1),
    tz,
    String(navigator.hardwareConcurrency || ''),
    String(nav.deviceMemory || ''),
    String(navigator.maxTouchPoints || 0),
    getWebGLRendererHint(),
  ].join('||');

  let hex: string;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const data = new TextEncoder().encode(raw);
    const digest = await crypto.subtle.digest('SHA-256', data);
    hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 32);
  } else {
    hex = fallbackHexHash(raw);
  }

  cachedFingerprint = hex;
  return hex;
}
