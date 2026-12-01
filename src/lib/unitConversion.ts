/**
 * Retail unit normalization, compatibility discovery, and bi-directional conversion helpers
 * for loose inventory sales, fractional quantities, and proportional pricing.
 */

export type UnitFamily = 'mass' | 'volume' | 'length' | 'count_dozen' | 'discrete';

interface UnitDefinition {
  canonical: string;
  label: string;
  family: UnitFamily;
  /** Factor relative to the family's smallest anchor unit (g, ml, cm, pcs) */
  toFamilyAnchor: number;
  allowFractional: boolean;
}

const UNIT_DEFINITIONS: Record<string, UnitDefinition> = {
  // Mass (anchor: g)
  mg: { canonical: 'mg', label: 'mg', family: 'mass', toFamilyAnchor: 0.001, allowFractional: true },
  milligram: { canonical: 'mg', label: 'mg', family: 'mass', toFamilyAnchor: 0.001, allowFractional: true },
  milligrams: { canonical: 'mg', label: 'mg', family: 'mass', toFamilyAnchor: 0.001, allowFractional: true },
  g: { canonical: 'g', label: 'g', family: 'mass', toFamilyAnchor: 1, allowFractional: true },
  gm: { canonical: 'g', label: 'g', family: 'mass', toFamilyAnchor: 1, allowFractional: true },
  gms: { canonical: 'g', label: 'g', family: 'mass', toFamilyAnchor: 1, allowFractional: true },
  gram: { canonical: 'g', label: 'g', family: 'mass', toFamilyAnchor: 1, allowFractional: true },
  grams: { canonical: 'g', label: 'g', family: 'mass', toFamilyAnchor: 1, allowFractional: true },
  kg: { canonical: 'kg', label: 'kg', family: 'mass', toFamilyAnchor: 1000, allowFractional: true },
  kgs: { canonical: 'kg', label: 'kg', family: 'mass', toFamilyAnchor: 1000, allowFractional: true },
  kilogram: { canonical: 'kg', label: 'kg', family: 'mass', toFamilyAnchor: 1000, allowFractional: true },
  kilograms: { canonical: 'kg', label: 'kg', family: 'mass', toFamilyAnchor: 1000, allowFractional: true },
  quintal: { canonical: 'quintal', label: 'Quintal', family: 'mass', toFamilyAnchor: 100000, allowFractional: true },
  ton: { canonical: 'ton', label: 'Ton', family: 'mass', toFamilyAnchor: 1000000, allowFractional: true },

  // Volume (anchor: ml)
  ml: { canonical: 'ml', label: 'ml', family: 'volume', toFamilyAnchor: 1, allowFractional: true },
  milliliter: { canonical: 'ml', label: 'ml', family: 'volume', toFamilyAnchor: 1, allowFractional: true },
  milliliters: { canonical: 'ml', label: 'ml', family: 'volume', toFamilyAnchor: 1, allowFractional: true },
  millilitre: { canonical: 'ml', label: 'ml', family: 'volume', toFamilyAnchor: 1, allowFractional: true },
  millilitres: { canonical: 'ml', label: 'ml', family: 'volume', toFamilyAnchor: 1, allowFractional: true },
  l: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  ltr: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  ltrs: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  liter: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  liters: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  litre: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },
  litres: { canonical: 'l', label: 'L', family: 'volume', toFamilyAnchor: 1000, allowFractional: true },

  // Length (anchor: cm)
  cm: { canonical: 'cm', label: 'cm', family: 'length', toFamilyAnchor: 1, allowFractional: true },
  m: { canonical: 'm', label: 'm', family: 'length', toFamilyAnchor: 100, allowFractional: true },
  meter: { canonical: 'm', label: 'm', family: 'length', toFamilyAnchor: 100, allowFractional: true },
  meters: { canonical: 'm', label: 'm', family: 'length', toFamilyAnchor: 100, allowFractional: true },
  metre: { canonical: 'm', label: 'm', family: 'length', toFamilyAnchor: 100, allowFractional: true },
  metres: { canonical: 'm', label: 'm', family: 'length', toFamilyAnchor: 100, allowFractional: true },
  ft: { canonical: 'ft', label: 'ft', family: 'length', toFamilyAnchor: 30.48, allowFractional: true },
  feet: { canonical: 'ft', label: 'ft', family: 'length', toFamilyAnchor: 30.48, allowFractional: true },
  foot: { canonical: 'ft', label: 'ft', family: 'length', toFamilyAnchor: 30.48, allowFractional: true },

  // Countable Dozen <-> Piece (anchor: piece)
  pcs: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  pc: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  piece: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  pieces: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  unit: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  units: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  nos: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  no: { canonical: 'piece', label: 'Piece', family: 'count_dozen', toFamilyAnchor: 1, allowFractional: false },
  dozen: { canonical: 'dozen', label: 'Dozen', family: 'count_dozen', toFamilyAnchor: 12, allowFractional: true },
  dz: { canonical: 'dozen', label: 'Dozen', family: 'count_dozen', toFamilyAnchor: 12, allowFractional: true },
};

export const RETAIL_UNIT_OPTIONS = [
  'Piece',
  'kg',
  'g',
  'L',
  'ml',
  'Packet',
  'Box',
  'Dozen',
  'm',
  'cm',
  'Bag',
  'Bottle',
  'Set',
] as const;

export function normalizeUnitKey(unit?: string | null): string {
  return String(unit || '')
    .trim()
    .toLowerCase()
    .replace(/\./g, '');
}

export function getUnitDefinition(unit?: string | null): UnitDefinition | null {
  const key = normalizeUnitKey(unit);
  if (!key) return null;
  return UNIT_DEFINITIONS[key] || null;
}

export function isFractionalUnit(unit?: string | null): boolean {
  const def = getUnitDefinition(unit);
  return def ? def.allowFractional : false;
}

export function formatDisplayUnit(unit?: string | null): string {
  const raw = String(unit || '').trim();
  if (!raw) return 'Piece';
  const def = getUnitDefinition(raw);
  return def ? def.label : raw;
}

export function roundQuantity(qty: number, decimals = 4): number {
  if (!Number.isFinite(qty)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(qty * factor) / factor;
}

export function roundCurrency(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100) / 100;
}

/**
 * Computes multiplicative factor converting 1 `fromUnit` into `toUnit`.
 * Example:
 *  getUnitConversionFactor('kg', 'g') => 1000  (2.5 kg * 1000 = 2500 g)
 *  getUnitConversionFactor('g', 'kg') => 0.001 (500 g * 0.001 = 0.5 kg)
 *  getUnitConversionFactor('l', 'ml') => 1000
 *  getUnitConversionFactor('dozen', 'piece') => 12
 * Returns `1` when units normalize to the same canonical unit.
 * Returns `null` when units are incompatible across families.
 */
export function getUnitConversionFactor(fromUnit?: string | null, toUnit?: string | null): number | null {
  const fromKey = normalizeUnitKey(fromUnit);
  const toKey = normalizeUnitKey(toUnit);
  if (!fromKey || !toKey) return 1;
  if (fromKey === toKey) return 1;

  const fromDef = UNIT_DEFINITIONS[fromKey];
  const toDef = UNIT_DEFINITIONS[toKey];

  if (fromDef && toDef) {
    if (fromDef.canonical === toDef.canonical) return 1;
    if (fromDef.family !== toDef.family) return null;
    return fromDef.toFamilyAnchor / toDef.toFamilyAnchor;
  }

  return null;
}

/**
 * Returns the list of compatible retail unit labels available for a product whose
 * inventory is stored in `inventoryUnit`.
 */
export function getCompatibleUnits(inventoryUnit?: string | null): string[] {
  const display = formatDisplayUnit(inventoryUnit);
  const def = getUnitDefinition(inventoryUnit);
  if (!def) return [display];

  switch (def.family) {
    case 'mass':
      return ['kg', 'g', 'mg'];
    case 'volume':
      return ['L', 'ml'];
    case 'length':
      return ['m', 'cm', 'ft'];
    case 'count_dozen':
      return ['Piece', 'Dozen'];
    default:
      return [display];
  }
}

/**
 * Computes suggested selling price per `targetUnit` from a catalog price defined per `baseUnit`.
 */
export function calculateConvertedUnitPrice(
  baseSellingPrice: number,
  baseUnit?: string | null,
  targetUnit?: string | null
): number {
  const basePrice = Number(baseSellingPrice) || 0;
  const factor = getUnitConversionFactor(targetUnit, baseUnit);
  if (factor === null) return roundCurrency(basePrice);
  return roundCurrency(basePrice * factor);
}

/**
 * Computes exact inventory deduction quantity in the product's inventory base unit.
 * Example: sold `2.5` `'kg'`, inventoryUnit `'g'` -> deducts `2500` (`g`).
 * Example: sold `500` `'g'`, inventoryUnit `'kg'` -> deducts `0.5` (`kg`).
 */
export function calculateStockDeductionQuantity(
  soldQuantity: number,
  soldUnit?: string | null,
  inventoryUnit?: string | null
): number {
  const qty = Math.max(0, Number(soldQuantity) || 0);
  const factor = getUnitConversionFactor(soldUnit, inventoryUnit);
  if (factor === null) return roundQuantity(qty, 4);
  return roundQuantity(qty * factor, 4);
}
