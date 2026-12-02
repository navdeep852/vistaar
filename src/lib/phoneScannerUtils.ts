/**
 * Pure helper utilities for Phone-to-Desktop POS barcode scanner pairing.
 * Safe for both browser bundles and Node unit tests.
 */

export type PhoneScannerSessionStatus = 'waiting' | 'connected' | 'disconnected' | 'expired';

export interface PairingUrlParams {
  sessionId: string;
  token: string;
}

const DEFAULT_PUBLIC_APP_ORIGIN = 'https://www.vistaarone.com';

function canonicalizePublicOrigin(origin: string): string {
  const cleaned = origin.trim().replace(/\/+$/, '');
  if (/^https?:\/\/(?:www\.)?vistaarone\.com$/i.test(cleaned)) {
    return DEFAULT_PUBLIC_APP_ORIGIN;
  }
  return cleaned;
}

export function resolvePublicScannerOrigin(
  currentOrigin?: string,
  envPublicUrl?: string,
  customBaseUrl?: string,
  isNativeContainer?: boolean
): string {
  const custom = String(customBaseUrl || '').trim().replace(/\/+$/, '');
  if (custom && /^https?:\/\//i.test(custom)) {
    return canonicalizePublicOrigin(custom);
  }

  const origin = String(currentOrigin || '').trim().replace(/\/+$/, '');
  const isLocalTauriOrCapacitor =
    Boolean(isNativeContainer) ||
    !origin ||
    origin.includes('tauri.localhost') ||
    origin.startsWith('tauri://') ||
    origin.startsWith('capacitor://') ||
    origin.startsWith('file://');

  if (!isLocalTauriOrCapacitor && /^https?:\/\//i.test(origin)) {
    // Prefer production public URL when origin is desktop localhost loopback unless running dev HTTP explicitly
    if (!origin.includes('localhost') && !origin.includes('127.0.0.1')) {
      return canonicalizePublicOrigin(origin);
    }
  }

  const envUrl = String(envPublicUrl || '').trim().replace(/\/+$/, '');
  if (envUrl && /^https?:\/\//i.test(envUrl)) {
    return canonicalizePublicOrigin(envUrl);
  }

  if (origin && (origin.includes('localhost') || origin.includes('127.0.0.1')) && !isLocalTauriOrCapacitor) {
    return origin;
  }

  return DEFAULT_PUBLIC_APP_ORIGIN;
}

export function buildScannerPairingUrl(
  sessionId: string,
  token: string,
  options?: {
    currentOrigin?: string;
    envPublicUrl?: string;
    customBaseUrl?: string;
    isNativeContainer?: boolean;
  }
): string {
  const detectedNative =
    typeof window !== 'undefined' &&
    Boolean((window as any)?.Capacitor?.isNativePlatform?.());
  const baseOrigin = resolvePublicScannerOrigin(
    options?.currentOrigin ?? (typeof window !== 'undefined' ? window.location.origin : ''),
    options?.envPublicUrl,
    options?.customBaseUrl,
    options?.isNativeContainer ?? detectedNative
  );
  const sid = encodeURIComponent(String(sessionId || '').trim());
  const tok = encodeURIComponent(String(token || '').trim());
  return `${baseOrigin}/scan?session=${sid}&token=${tok}`;
}

export function parseScannerPairingParams(searchString: string): PairingUrlParams | null {
  try {
    const raw = searchString.startsWith('?') ? searchString.slice(1) : searchString;
    const params = new URLSearchParams(raw);
    const sessionId = (params.get('session') || '').trim();
    const token = (params.get('token') || '').trim();
    if (!sessionId || !token) return null;
    return { sessionId, token };
  } catch {
    return null;
  }
}

export function parsePairingUrlFromQrText(qrText: string): PairingUrlParams | null {
  const trimmed = String(qrText || '').trim();
  if (!trimmed) return null;
  try {
    if (trimmed.includes('?')) {
      const idx = trimmed.indexOf('?');
      return parseScannerPairingParams(trimmed.slice(idx));
    }
    return parseScannerPairingParams(trimmed);
  } catch {
    return null;
  }
}

export function isScannerSessionExpired(expiresAt: string | number | Date, nowMs: number = Date.now()): boolean {
  const ts = typeof expiresAt === 'number' ? expiresAt : new Date(expiresAt).getTime();
  if (!Number.isFinite(ts)) return true;
  return ts <= nowMs;
}
