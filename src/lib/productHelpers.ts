import type { Product } from '../types/index.ts';
import {
  calculateStockDeductionQuantity,
  calculateConvertedUnitPrice,
  formatDisplayUnit,
  roundQuantity,
} from './unitConversion.ts';

/**
 * Get display name for a product across different schema variations
 */
export const getProductDisplayName = (p: Partial<Product> | any): string => {
  if (!p) return '';
  return p.productName || p.name || 'Untitled Product';
};

/**
 * Get human-facing Part Number / Code for a product
 */
export const getProductPartNumber = (p: Partial<Product> | any): string => {
  if (!p) return '';
  return p.partNumber || p.part_number || p.productCode || p.product_code || p.sku || '';
};

/**
 * Get authoritative default selling price for a product
 */
export const getProductSellingPrice = (p: Partial<Product> | any): number => {
  if (!p) return 0;
  const price = p.sellingPrice ?? p.selling_price ?? p.currentSellPrice ?? p.current_sell_price ?? p.price;
  return typeof price === 'number' ? price : Number(price) || 0;
};

/**
 * Get authoritative tax/GST rate percentage for a product
 */
export const getProductTaxRate = (p: Partial<Product> | any): number => {
  if (!p) return 0;
  const tax = p.taxPercent ?? p.tax_percent ?? p.gstRate ?? p.gst_rate;
  return typeof tax === 'number' ? tax : (tax !== undefined && tax !== null ? Number(tax) : 18);
};

/**
 * Get current stock count for a product
 */
export const getProductStock = (p: Partial<Product> | any): number => {
  if (!p) return 0;
  const stock = p.currentStock ?? p.current_stock ?? p.stock;
  return typeof stock === 'number' ? stock : Number(stock) || 0;
};

/**
 * Rank search results according to strict priority order:
 * 1. Exact Part Number match
 * 2. Part Number starts-with match
 * 3. Part Number contains match
 * 4. Product Name match
 * 5. SKU / Product Code / Barcode match
 */
export const rankProductSearchResults = (query: string, products: Product[]): Product[] => {
  const q = query.trim().toLowerCase();
  if (!q) return products;

  const exactPartNumber: Product[] = [];
  const partNumberStartsWith: Product[] = [];
  const partNumberContains: Product[] = [];
  const nameMatch: Product[] = [];
  const otherMatch: Product[] = [];

  const seenIds = new Set<string>();

  for (const p of products) {
    const pId = p.id || `${p.name}-${p.sku}`;
    if (seenIds.has(pId)) continue;

    const partNo = (p.partNumber || (p as any).part_number || '').trim().toLowerCase();
    const prodName = (p.name || (p as any).productName || '').trim().toLowerCase();
    const sku = (p.sku || (p as any).product_code || '').trim().toLowerCase();
    const barcode = ((p as any).barcode || '').trim().toLowerCase();

    if (partNo === q) {
      exactPartNumber.push(p);
      seenIds.add(pId);
    } else if (partNo.startsWith(q)) {
      partNumberStartsWith.push(p);
      seenIds.add(pId);
    } else if (partNo.includes(q)) {
      partNumberContains.push(p);
      seenIds.add(pId);
    } else if (prodName.includes(q)) {
      nameMatch.push(p);
      seenIds.add(pId);
    } else if (sku.includes(q) || barcode.includes(q)) {
      otherMatch.push(p);
      seenIds.add(pId);
    }
  }

  return [
    ...exactPartNumber,
    ...partNumberStartsWith,
    ...partNumberContains,
    ...nameMatch,
    ...otherMatch,
  ];
};

/**
 * Determines whether a line item row is completely empty and unused.
 * Completely empty rows contain no product ID, no valid product name, no part number,
 * no description, and no selling price > 0.
 *
 * Such rows are created as UI conveniences (e.g. "+ Add More Product") and must
 * be automatically ignored/removed before calculation, validation, stock checking,
 * saving, and document conversion.
 */
export const isEmptyLineItem = (item: any): boolean => {
  if (!item) return true;

  // Has a valid database product ID
  const pId = item.productId || item.product_id;
  if (pId && typeof pId === 'string' && pId.trim() !== '' && pId !== 'null' && pId !== 'undefined') {
    return false;
  }

  // Has a user-entered product name (ignore placeholders like "Select product...")
  const rawName = (item.productName || item.product_name || item.name || '').trim();
  const hasValidName = rawName !== '' && rawName.toLowerCase() !== 'select product...' && rawName !== 'item';
  if (hasValidName) {
    return false;
  }

  // Has a user-entered part number
  const partNo = (item.partNumber || item.part_number || '').trim();
  if (partNo !== '') {
    return false;
  }

  // Has a user-entered description
  const desc = (item.description || '').trim();
  if (desc !== '') {
    return false;
  }

  // Has a non-zero selling price
  const price = Number(item.sellingPrice ?? item.selling_price ?? item.price ?? item.rate ?? 0);
  if (price > 0) {
    return false;
  }

  // If none of the above are present, it is completely empty
  return true;
};

/**
 * Filters an array of line items, removing completely empty and unused rows.
 */
export const filterValidLineItems = <T = any>(items: T[] | undefined | null): T[] => {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => !isEmptyLineItem(item));
};

export interface CartSelectionLineItem {
  itemType?: 'product' | 'custom';
  productId?: string;
  productName: string;
  description?: string;
  partNumber?: string;
  sku?: string;
  unit?: string;
  inventoryUnit?: string;
  quantity: number;
  sellingPrice: number;
  defaultSellingPrice?: number;
  taxPercent: number;
  discountAmount?: number;
  availableStock?: number;
}

export interface ProductCartApplyOptions {
  rowIndex?: number;
  isInvoiceTaxEnabled?: boolean;
  enforceStockCap?: boolean;
  requestedQuantity?: number;
  requestedUnit?: string;
}

export interface ProductCartApplyResult<T extends CartSelectionLineItem> {
  items: T[];
  action: 'incremented' | 'added' | 'rejected_out_of_stock' | 'rejected_insufficient_stock';
  targetIndex: number;
  newQuantity: number;
  availableStock: number;
}

/**
 * Shared pure state transition for adding or incrementing a catalog product
 * into POS / Invoice line items while preserving stock and selling price logic.
 */
export function applyProductSelectionToLineItems<T extends CartSelectionLineItem>(
  currentItems: T[],
  product: Product,
  options: ProductCartApplyOptions = {}
): ProductCartApplyResult<T> {
  const {
    rowIndex,
    isInvoiceTaxEnabled = false,
    enforceStockCap = false,
    requestedQuantity,
    requestedUnit,
  } = options;

  const items = Array.isArray(currentItems) ? [...currentItems] : [];
  const displayName = getProductDisplayName(product);
  const partNo = getProductPartNumber(product);
  const sellPrice = getProductSellingPrice(product);
  const taxRate = isInvoiceTaxEnabled ? getProductTaxRate(product) : 0;
  const stock = getProductStock(product);
  const inventoryUnit = formatDisplayUnit(product.unit || 'Piece');
  const targetUnit = requestedUnit ? formatDisplayUnit(requestedUnit) : inventoryUnit;

  const existingIndex = items.findIndex(
    (item, idx) => idx !== rowIndex && item.productId && item.productId === product.id && (!requestedUnit || formatDisplayUnit(item.unit || inventoryUnit) === targetUnit)
  );

  if (existingIndex > -1) {
    const existing = items[existingIndex];
    const requestedIncrement =
      requestedQuantity !== undefined && requestedQuantity > 0
        ? requestedQuantity
        : rowIndex !== undefined && items[rowIndex] && items[rowIndex].quantity > 0
        ? items[rowIndex].quantity
        : 1;
    const nextQty = roundQuantity((existing.quantity || 0) + requestedIncrement, 4);
    const activeUnit = existing.unit || inventoryUnit;
    const baseInvUnit = existing.inventoryUnit || inventoryUnit;
    const otherRowsDeducted = items.reduce((sum, item, idx) => {
      if (idx === existingIndex || item.productId !== product.id) return sum;
      return sum + calculateStockDeductionQuantity(item.quantity, item.unit || baseInvUnit, baseInvUnit);
    }, 0);
    const requiredStock = roundQuantity(
      otherRowsDeducted + calculateStockDeductionQuantity(nextQty, activeUnit, baseInvUnit),
      4
    );

    if (enforceStockCap) {
      if (stock <= 0) {
        return {
          items,
          action: 'rejected_out_of_stock',
          targetIndex: existingIndex,
          newQuantity: existing.quantity || 0,
          availableStock: stock,
        };
      }
      if (requiredStock > stock) {
        return {
          items,
          action: 'rejected_insufficient_stock',
          targetIndex: existingIndex,
          newQuantity: existing.quantity || 0,
          availableStock: stock,
        };
      }
    }

    items[existingIndex] = {
      ...existing,
      inventoryUnit: baseInvUnit,
      defaultSellingPrice: existing.defaultSellingPrice ?? sellPrice,
      quantity: nextQty,
      availableStock: stock,
    };

    if (
      rowIndex !== undefined &&
      items[rowIndex] &&
      !items[rowIndex].productId &&
      items[rowIndex].itemType !== 'custom'
    ) {
      items.splice(rowIndex, 1);
    }

    return {
      items,
      action: 'incremented',
      targetIndex: existingIndex,
      newQuantity: nextQty,
      availableStock: stock,
    };
  }

  const targetIdx =
    rowIndex !== undefined && rowIndex >= 0 && rowIndex < items.length
      ? rowIndex
      : items.findIndex((i) => isEmptyLineItem(i));

  const existingRow = targetIdx > -1 ? items[targetIdx] : undefined;
  const qty =
    requestedQuantity !== undefined && requestedQuantity > 0
      ? roundQuantity(requestedQuantity, 4)
      : existingRow?.quantity && existingRow.quantity > 0
      ? existingRow.quantity
      : 1;
  const convertedUnitPrice = calculateConvertedUnitPrice(sellPrice, inventoryUnit, targetUnit);
  const existingProductRowsDeducted = items.reduce((sum, item, idx) => {
    if (idx === targetIdx || item.productId !== product.id) return sum;
    return sum + calculateStockDeductionQuantity(item.quantity, item.unit || inventoryUnit, inventoryUnit);
  }, 0);
  const requiredBaseStock = roundQuantity(
    existingProductRowsDeducted + calculateStockDeductionQuantity(qty, targetUnit, inventoryUnit),
    4
  );

  if (enforceStockCap) {
    if (stock <= 0) {
      return {
        items,
        action: 'rejected_out_of_stock',
        targetIndex: -1,
        newQuantity: 0,
        availableStock: stock,
      };
    }
    if (requiredBaseStock > stock) {
      return {
        items,
        action: 'rejected_insufficient_stock',
        targetIndex: -1,
        newQuantity: 0,
        availableStock: stock,
      };
    }
  }

  if (targetIdx > -1) {
    items[targetIdx] = {
      ...existingRow,
      itemType: 'product',
      productId: product.id,
      productName: displayName,
      description: undefined,
      partNumber: partNo,
      sku: product.sku || '',
      unit: targetUnit,
      inventoryUnit,
      quantity: qty,
      sellingPrice: convertedUnitPrice,
      defaultSellingPrice: sellPrice,
      taxPercent: taxRate,
      discountAmount: existingRow?.discountAmount ?? 0,
      availableStock: stock,
    } as T;

    return {
      items,
      action: 'added',
      targetIndex: targetIdx,
      newQuantity: qty,
      availableStock: stock,
    };
  }

  const newRow: CartSelectionLineItem = {
    itemType: 'product',
    productId: product.id,
    productName: displayName,
    description: undefined,
    partNumber: partNo,
    sku: product.sku || '',
    unit: targetUnit,
    inventoryUnit,
    quantity: qty,
    sellingPrice: convertedUnitPrice,
    defaultSellingPrice: sellPrice,
    taxPercent: taxRate,
    discountAmount: 0,
    availableStock: stock,
  };
  items.push(newRow as T);

  return {
    items,
    action: 'added',
    targetIndex: items.length - 1,
    newQuantity: 1,
    availableStock: stock,
  };
}
