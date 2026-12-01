import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeBarcode,
  validateBarcode,
  findDuplicateBarcodeProduct,
  findProductByBarcode,
  isDuplicateScanWithinCooldown,
} from '../src/lib/barcodeUtils.ts';
import {
  applyProductSelectionToLineItems,
  type CartSelectionLineItem,
} from '../src/lib/productHelpers.ts';
import { categorizeSupabaseError } from '../src/lib/supabaseError.ts';
import type { Product } from '../src/types/index.ts';

const rootDir = path.resolve(import.meta.dirname, '..');

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod-1',
    name: 'Test Item',
    productName: 'Test Item',
    partNumber: 'PN-001',
    sku: 'SKU-001',
    categoryId: 'cat-1',
    unit: 'Piece',
    buyPrice: 100,
    sellingPrice: 150,
    minimumStock: 5,
    currentStock: 10,
    taxPercent: 18,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('VISTAAR — Barcode Normalization & Validation', () => {
  it('1. Normalizes whitespace and scanner control characters cleanly', () => {
    assert.equal(normalizeBarcode('  8901234567890\r\n '), '8901234567890');
    assert.equal(normalizeBarcode('\tCODE-128-ABC\n'), 'CODE-128-ABC');
    assert.equal(normalizeBarcode(null), '');
    assert.equal(normalizeBarcode(undefined), '');
  });

  it('2. Allows products without barcode and rejects barcodes exceeding 100 chars', () => {
    const emptyRes = validateBarcode('');
    assert.equal(emptyRes.valid, true);
    assert.equal(emptyRes.normalized, '');

    const validRes = validateBarcode(' 8901491101837 ');
    assert.equal(validRes.valid, true);
    assert.equal(validRes.normalized, '8901491101837');

    const tooLong = validateBarcode('X'.repeat(101));
    assert.equal(tooLong.valid, false);
  });
});

describe('VISTAAR — Workspace Barcode Uniqueness & Lookup', () => {
  const wsAProducts: Product[] = [
    makeProduct({ id: 'p-1', name: 'Bearing 6205', barcode: '8901234567890', currentStock: 5, sellingPrice: 250 }),
    makeProduct({ id: 'p-2', name: 'Oil Seal', barcode: undefined, currentStock: 12, sellingPrice: 90 }),
    makeProduct({ id: 'p-3', name: 'Filter Pack', barcode: '   ', currentStock: 3, sellingPrice: 180 }),
    makeProduct({ id: 'p-4', name: 'Discontinued Item', barcode: '12345678', active: false, currentStock: 8 }),
  ];

  it('3. Enforces uniqueness within workspace while allowing products without barcodes and same-product edits', () => {
    // Duplicate against another active product
    const dup = findDuplicateBarcodeProduct(wsAProducts, '8901234567890');
    assert.equal(dup?.id, 'p-1');

    // Editing the same product with its own barcode must be allowed
    const selfEdit = findDuplicateBarcodeProduct(wsAProducts, '8901234567890', 'p-1');
    assert.equal(selfEdit, undefined);

    // Empty/null barcodes never collide with other barcode-less products
    assert.equal(findDuplicateBarcodeProduct(wsAProducts, ''), undefined);
    assert.equal(findDuplicateBarcodeProduct(wsAProducts, null), undefined);

    // Inactive/deleted product barcode does not block active reuse
    assert.equal(findDuplicateBarcodeProduct(wsAProducts, '12345678'), undefined);
  });

  it('4. Workspace-level isolation: identical barcode in another workspace does not conflict or leak', () => {
    const wsBProducts: Product[] = [
      makeProduct({ id: 'p-b1', name: 'Workspace B Product', barcode: '8901234567890', currentStock: 20 }),
    ];

    const lookupA = findProductByBarcode(wsAProducts, '8901234567890');
    const lookupB = findProductByBarcode(wsBProducts, '8901234567890');

    assert.equal(lookupA?.id, 'p-1');
    assert.equal(lookupB?.id, 'p-b1');
    assert.notEqual(lookupA?.id, lookupB?.id);
  });

  it('5. Exact barcode lookup ignores inactive records and returns undefined for unknown barcodes', () => {
    assert.equal(findProductByBarcode(wsAProducts, '8901234567890\r\n')?.id, 'p-1');
    assert.equal(findProductByBarcode(wsAProducts, '12345678'), undefined);
    assert.equal(findProductByBarcode(wsAProducts, '9999999999999'), undefined);
  });
});

describe('VISTAAR — POS Cart Addition, Duplicate Scans & Stock Validation', () => {
  const emptyRow: CartSelectionLineItem = {
    itemType: 'product',
    productName: '',
    partNumber: '',
    sku: '',
    unit: 'Pcs',
    quantity: 1,
    sellingPrice: 0,
    taxPercent: 0,
    discountAmount: 0,
    availableStock: 0,
  };

  it('6. Adds scanned product into empty row using sellingPrice and stock, then increments on repeat scan', () => {
    const itemA = makeProduct({
      id: 'item-a',
      name: 'LED Bulb 9W',
      partNumber: 'LED-9W',
      barcode: '8901111111111',
      sellingPrice: 120,
      currentStock: 3,
    });

    const first = applyProductSelectionToLineItems([emptyRow], itemA, { enforceStockCap: true });
    assert.equal(first.action, 'added');
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].productId, 'item-a');
    assert.equal(first.items[0].sellingPrice, 120);
    assert.equal(first.items[0].quantity, 1);
    assert.equal(first.items[0].availableStock, 3);

    // Intentional subsequent scan increments quantity
    const second = applyProductSelectionToLineItems(first.items, itemA, { enforceStockCap: true });
    assert.equal(second.action, 'incremented');
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].quantity, 2);
  });

  it('7. Rejects out-of-stock products and caps scans at available stock', () => {
    const zeroStock = makeProduct({ id: 'zero', name: 'Empty Stock', currentStock: 0 });
    const rejectedZero = applyProductSelectionToLineItems([emptyRow], zeroStock, { enforceStockCap: true });
    assert.equal(rejectedZero.action, 'rejected_out_of_stock');
    assert.equal(rejectedZero.items[0].productId, undefined);

    const lowStock = makeProduct({ id: 'low', name: 'Limited Stock', currentStock: 1 });
    const addedOne = applyProductSelectionToLineItems([emptyRow], lowStock, { enforceStockCap: true });
    assert.equal(addedOne.action, 'added');

    const exceeded = applyProductSelectionToLineItems(addedOne.items, lowStock, { enforceStockCap: true });
    assert.equal(exceeded.action, 'rejected_insufficient_stock');
    assert.equal(exceeded.items[0].quantity, 1);
  });

  it('8. Supports multiple different products in a single POS cart', () => {
    const p1 = makeProduct({ id: 'p1', name: 'Item One', sellingPrice: 50, currentStock: 5 });
    const p2 = makeProduct({ id: 'p2', name: 'Item Two', sellingPrice: 75, currentStock: 5 });

    const r1 = applyProductSelectionToLineItems([emptyRow], p1, { enforceStockCap: true });
    const r2 = applyProductSelectionToLineItems(r1.items, p2, { enforceStockCap: true });

    assert.equal(r2.items.length, 2);
    assert.equal(r2.items[0].productId, 'p1');
    assert.equal(r2.items[1].productId, 'p2');
  });

  it('9. Prevents accidental duplicate scans within cooldown window', () => {
    const now = 100_000;
    const last = { barcode: '8901234567890', timestamp: now };

    assert.equal(isDuplicateScanWithinCooldown(last, '8901234567890', 2200, now + 500), true);
    assert.equal(isDuplicateScanWithinCooldown(last, '8901234567890', 2200, now + 2500), false);
    assert.equal(isDuplicateScanWithinCooldown(last, '8909999999999', 2200, now + 500), false);
  });
});

describe('VISTAAR — Database, Security, Permissions & Architecture Invariants', () => {
  it('10. Categorizes PostgreSQL 23505 barcode unique constraint violation gracefully', () => {
    const err = categorizeSupabaseError({
      code: '23505',
      message: 'duplicate key value violates unique constraint "idx_products_workspace_barcode_unique"',
      details: 'Key (workspace_id, lower(btrim(barcode)))=(abc, 890123) already exists.',
    });
    assert.equal(err.category, 'CONSTRAINT_ERROR');
    assert.match(err.userMessage, /Duplicate Barcode/i);
  });

  it('11. Migration 078 enforces per-workspace active barcode uniqueness without breaking NULL barcodes', () => {
    const migPath = path.resolve(rootDir, 'supabase/migrations/078_workspace_barcode_uniqueness_and_lookup.sql');
    assert.ok(fs.existsSync(migPath), 'Migration 078 must exist');
    const sql = fs.readFileSync(migPath, 'utf-8');
    assert.match(sql, /idx_products_workspace_barcode_unique/);
    assert.match(sql, /\(workspace_id,\s*lower\(btrim\(barcode\)\)\)/i);
    assert.match(sql, /WHERE barcode IS NOT NULL/i);
  });

  it('12. productService fetches barcode in getProducts and preserves barcode during partial updates', () => {
    const svc = fs.readFileSync(path.resolve(rootDir, 'src/services/supabase/productService.ts'), 'utf-8');
    const types = fs.readFileSync(path.resolve(rootDir, 'src/services/supabase/types.ts'), 'utf-8');

    // Ensure getProducts SELECT_FIELDS includes barcode so barcodes persist after refresh
    assert.match(svc, /SELECT_FIELDS = '[^']*barcode[^']*'/);
    assert.match(svc, /findProductByBarcode/);

    // Ensure toDbProduct checks property existence so omitted barcode never overwrites existing values
    assert.match(types, /'barcode' in prod && prod\.barcode !== undefined/);
  });

  it('13. BarcodeScanner supports required formats, rear camera preference, Start/Stop/Close, and stream track cleanup', () => {
    const scanner = fs.readFileSync(path.resolve(rootDir, 'src/components/BarcodeScanner.tsx'), 'utf-8');
    assert.match(scanner, /@zxing\/browser/);
    for (const fmt of ['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'QR_CODE']) {
      assert.ok(scanner.includes(fmt), `Missing format ${fmt}`);
    }
    assert.match(scanner, /facingMode:\s*\{\s*ideal:\s*'environment'\s*\}/);
    assert.match(scanner, /track\.stop\(\)/);
    assert.match(scanner, /releaseAllStreams\(\)/);
    assert.match(scanner, /Scan Next \/ Re-arm/);
  });

  it('14. AndroidManifest declares CAMERA permission for mobile WebView scanning and CounterSaleView integrates scanner + USB input', () => {
    const manifest = fs.readFileSync(path.resolve(rootDir, 'android/app/src/main/AndroidManifest.xml'), 'utf-8');
    assert.match(manifest, /android\.permission\.CAMERA/);

    const pos = fs.readFileSync(path.resolve(rootDir, 'src/views/CounterSaleView.tsx'), 'utf-8');
    assert.match(pos, /Scan Barcode/);
    assert.match(pos, /Browse Products/);
    assert.match(pos, /Quick Add Custom/);
    assert.match(pos, /Connect Phone Scanner/);
    assert.match(pos, /handleSelectProduct/);
    assert.match(pos, /handleBarcodeLookup/);
    assert.match(pos, /Unknown Barcode/);
  });
});
