import type { Product } from '../types/index.ts';

/**
 * Strips leading/trailing whitespace and embedded scanner control chars
 * (CR, LF, TAB, NUL) while preserving valid barcode/QR characters.
 */
export function normalizeBarcode(value?: string | null): string {
  if (value === undefined || value === null) return '';
  let cleaned = '';
  const str = String(value);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += str[i];
    }
  }
  return cleaned.trim();
}

export function normalizeBarcodeKey(value?: string | null): string {
  return normalizeBarcode(value).toLowerCase();
}

export function validateBarcode(value?: string | null): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const normalized = normalizeBarcode(value);
  if (!normalized) {
    return { valid: true, normalized: '' };
  }
  if (normalized.length > 100) {
    return {
      valid: false,
      normalized,
      error: 'Barcode number must be 100 characters or fewer.',
    };
  }
  return { valid: true, normalized };
}

/**
 * Checks whether another active product in the same workspace collection already uses this barcode.
 */
export function findDuplicateBarcodeProduct(
  products: Product[],
  rawBarcode?: string | null,
  excludeProductId?: string
): Product | undefined {
  const key = normalizeBarcodeKey(rawBarcode);
  if (!key) return undefined;

  return products.find((p) => {
    if (excludeProductId && p.id === excludeProductId) return false;
    if (p.active === false) return false;
    const existingKey = normalizeBarcodeKey((p as any).barcode);
    return existingKey !== '' && existingKey === key;
  });
}

/**
 * Finds the exact matching active product in a workspace product collection by normalized barcode.
 */
export function findProductByBarcode(
  products: Product[],
  rawBarcode?: string | null
): Product | undefined {
  const key = normalizeBarcodeKey(rawBarcode);
  if (!key || !Array.isArray(products)) return undefined;

  return products.find((p) => {
    if (p.active === false) return false;
    const existingKey = normalizeBarcodeKey((p as any).barcode);
    return existingKey !== '' && existingKey === key;
  });
}

/**
 * Returns true if the same normalized barcode was scanned within the cooldown window.
 * Prevents accidental repeated additions when a barcode stays in the camera frame.
 */
export function isDuplicateScanWithinCooldown(
  lastScan: { barcode: string; timestamp: number } | null | undefined,
  currentBarcode: string,
  cooldownMs: number = 2200,
  now: number = Date.now()
): boolean {
  if (!lastScan) return false;
  const prevKey = normalizeBarcodeKey(lastScan.barcode);
  const currKey = normalizeBarcodeKey(currentBarcode);
  if (!prevKey || !currKey || prevKey !== currKey) return false;
  return now - lastScan.timestamp < cooldownMs;
}
