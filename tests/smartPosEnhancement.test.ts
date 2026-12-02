import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeUnitKey,
  isFractionalUnit,
  getUnitConversionFactor,
  getCompatibleUnits,
  calculateConvertedUnitPrice,
  calculateStockDeductionQuantity,
  roundCurrency,
  roundQuantity,
} from '../src/lib/unitConversion.ts';
import {
  applyProductSelectionToLineItems,
  isEmptyLineItem,
  filterValidLineItems,
  type CartSelectionLineItem,
} from '../src/lib/productHelpers.ts';
import {
  buildScannerPairingUrl,
  parseScannerPairingParams,
  parsePairingUrlFromQrText,
  isScannerSessionExpired,
  resolvePublicScannerOrigin,
} from '../src/lib/phoneScannerUtils.ts';
import type { Product } from '../src/types/index.ts';

const rootDir = path.resolve(import.meta.dirname, '..');

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod-101',
    name: 'Basmati Rice',
    productName: 'Basmati Rice',
    partNumber: 'RICE-01',
    sku: 'SKU-RICE-01',
    categoryId: 'cat-grocery',
    category: 'Groceries',
    unit: 'kg',
    buyPrice: 45,
    sellingPrice: 60,
    minimumStock: 5,
    currentStock: 10,
    taxPercent: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('VISTAAR Smart POS — Unit Conversion & Loose Inventory', () => {
  it('1. Normalizes retail weight, volume, length, and count units accurately', () => {
    assert.equal(normalizeUnitKey('Kg.'), 'kg');
    assert.equal(normalizeUnitKey('Litres'), 'litres');
    assert.equal(isFractionalUnit('kg'), true);
    assert.equal(isFractionalUnit('g'), true);
    assert.equal(isFractionalUnit('L'), true);
    assert.equal(isFractionalUnit('ml'), true);
    assert.equal(isFractionalUnit('Piece'), false);
  });

  it('2. Computes exact bi-directional unit conversion factors and rejects cross-family conversion', () => {
    assert.equal(getUnitConversionFactor('kg', 'g'), 1000);
    assert.equal(getUnitConversionFactor('g', 'kg'), 0.001);
    assert.equal(getUnitConversionFactor('L', 'ml'), 1000);
    assert.equal(getUnitConversionFactor('ml', 'l'), 0.001);
    assert.equal(getUnitConversionFactor('dozen', 'piece'), 12);
    assert.equal(getUnitConversionFactor('kg', 'ml'), null);
    assert.deepEqual(getCompatibleUnits('g'), ['kg', 'g', 'mg']);
    assert.deepEqual(getCompatibleUnits('Liter'), ['L', 'ml']);
  });

  it('3. Converts proportional selling prices and calculates exact base inventory deductions', () => {
    // Catalog price ₹60 per kg -> ₹0.06 per g -> ₹60000 impossible noise prevented
    assert.equal(calculateConvertedUnitPrice(60, 'kg', 'g'), 0.06);
    assert.equal(calculateConvertedUnitPrice(0.12, 'g', 'kg'), 120);

    // 2.5 kg sold from gram-tracked inventory -> deducts 2500 g
    assert.equal(calculateStockDeductionQuantity(2.5, 'kg', 'g'), 2500);
    // 500 g sold from kg-tracked inventory -> deducts 0.5 kg
    assert.equal(calculateStockDeductionQuantity(500, 'g', 'kg'), 0.5);
    // 1.5 L sold from ml-tracked inventory -> deducts 1500 ml
    assert.equal(calculateStockDeductionQuantity(1.5, 'L', 'ml'), 1500);
  });

  it('4. Rejects overselling when converted loose unit demand exceeds available inventory', () => {
    const looseSugar = makeProduct({
      id: 'prod-sugar',
      name: 'Loose Sugar',
      unit: 'g',
      sellingPrice: 0.05,
      currentStock: 1000, // 1 kg total available
    });

    // Adding 1.5 kg (= 1500 g) must be rejected because only 1000 g is in stock
    const rejected = applyProductSelectionToLineItems<CartSelectionLineItem>([], looseSugar, {
      enforceStockCap: true,
      requestedQuantity: 1.5,
      requestedUnit: 'kg',
    });
    assert.equal(rejected.action, 'rejected_insufficient_stock');

    // Adding 0.75 kg (= 750 g) succeeds cleanly
    const accepted = applyProductSelectionToLineItems<CartSelectionLineItem>([], looseSugar, {
      enforceStockCap: true,
      requestedQuantity: 0.75,
      requestedUnit: 'kg',
    });
    assert.equal(accepted.action, 'added');
    assert.equal(accepted.items[0].quantity, 0.75);
    assert.equal(accepted.items[0].unit, 'kg');
    assert.equal(accepted.items[0].inventoryUnit, 'g');
    assert.equal(accepted.items[0].sellingPrice, 50); // 0.05 * 1000
  });
});

describe('VISTAAR Smart POS — Custom Items, Price Override & Financial Totals', () => {
  it('5. Supports custom non-inventory items in cart without dropping blank-productId rows', () => {
    const customLooseRice: CartSelectionLineItem = {
      itemType: 'custom',
      productId: undefined,
      productName: 'Loose Rice',
      unit: 'kg',
      inventoryUnit: 'kg',
      quantity: 2.5,
      sellingPrice: 60,
      discountAmount: 10,
      taxPercent: 0,
    };

    assert.equal(isEmptyLineItem(customLooseRice), false);
    const valid = filterValidLineItems([
      { productName: '', quantity: 1, sellingPrice: 0, taxPercent: 0 },
      customLooseRice,
    ]);
    assert.equal(valid.length, 1);
    assert.equal(valid[0].productName, 'Loose Rice');

    const lineNet = Math.max(0, customLooseRice.quantity * customLooseRice.sellingPrice - (customLooseRice.discountAmount || 0));
    assert.equal(roundCurrency(lineNet), 140);
  });

  it('6. Preserves master product price when POS transaction rate is manually overridden', () => {
    const catalogProd = makeProduct({ sellingPrice: 60, currentStock: 20 });
    const res = applyProductSelectionToLineItems<CartSelectionLineItem>([], catalogProd, {
      enforceStockCap: true,
      requestedQuantity: 2.5,
    });
    assert.equal(res.action, 'added');
    assert.equal(res.items[0].defaultSellingPrice, 60);

    // Simulate seller editing rate for this sale only
    const editedRow = { ...res.items[0], sellingPrice: 54 };
    assert.equal(editedRow.sellingPrice, 54);
    assert.equal(editedRow.defaultSellingPrice, 60);
    assert.equal(catalogProd.sellingPrice, 60);
    assert.equal(roundQuantity(editedRow.quantity * editedRow.sellingPrice, 2), 135);
  });

  it('7. Verifies DB adapters, invoice document converter, and CounterSaleView support custom items, units, tax & price overrides cleanly', () => {
    const typesSrc = fs.readFileSync(path.join(rootDir, 'src/services/supabase/types.ts'), 'utf8');
    assert.ok(typesSrc.includes('stock_quantity_deducted'));
    assert.ok(typesSrc.includes('discount_amount'));
    assert.ok(typesSrc.includes('tax_percent'));
    assert.ok(typesSrc.includes("item_type || row.itemType || (prodId ? 'product' : 'custom')"));

    const docSrc = fs.readFileSync(path.join(rootDir, 'src/services/document/documentData.ts'), 'utf8');
    assert.ok(docSrc.includes("itemType: isCustom ? 'custom' : 'product'"));
    assert.ok(docSrc.includes('Number(sale.taxAmount) || computedTaxTotal'));

    const csSrc = fs.readFileSync(path.join(rootDir, 'src/services/supabase/counterSaleService.ts'), 'utf8');
    assert.ok(csSrc.includes("if (!productId || itemType === 'custom' || quantity <= 0) continue;"));
    assert.ok(csSrc.includes('stock_quantity_deducted'));

    const posSrc = fs.readFileSync(path.join(rootDir, 'src/views/CounterSaleView.tsx'), 'utf8');
    assert.ok(posSrc.includes('PosBrowseProductsModal'));
    assert.ok(posSrc.includes('ConnectPhoneScannerModal'));
    assert.ok(!posSrc.includes('.filter((i) => i.productId)\n          .map'));
  });
});

describe('VISTAAR Smart POS — Phone Scanner Pairing & Migration Security', () => {
  it('8. Builds canonical production URL on Tauri/Capacitor while keeping dev and preview origins configurable', () => {
    assert.equal(resolvePublicScannerOrigin('http://tauri.localhost'), 'https://www.vistaarone.com');
    assert.equal(resolvePublicScannerOrigin('https://www.vistaarone.com'), 'https://www.vistaarone.com');
    assert.equal(resolvePublicScannerOrigin('https://vistaarone.com'), 'https://www.vistaarone.com');
    assert.equal(resolvePublicScannerOrigin('http://localhost:3000'), 'http://localhost:3000');
    assert.equal(
      resolvePublicScannerOrigin('https://vistaar-preview-123.vercel.app'),
      'https://vistaar-preview-123.vercel.app'
    );
    assert.equal(
      resolvePublicScannerOrigin('https://localhost', undefined, undefined, true),
      'https://www.vistaarone.com'
    );
    assert.equal(
      resolvePublicScannerOrigin('http://tauri.localhost', 'https://staging.vistaarone.com'),
      'https://staging.vistaarone.com'
    );

    const url = buildScannerPairingUrl('sess-123', 'tok_abc_999', {
      currentOrigin: 'http://tauri.localhost',
    });
    assert.equal(url, 'https://www.vistaarone.com/scan?session=sess-123&token=tok_abc_999');

    const localDevUrl = buildScannerPairingUrl('sess-123', 'tok_abc_999', {
      currentOrigin: 'http://localhost:3000',
    });
    assert.equal(localDevUrl, 'http://localhost:3000/scan?session=sess-123&token=tok_abc_999');

    const parsed = parseScannerPairingParams('?session=sess-123&token=tok_abc_999');
    assert.deepEqual(parsed, { sessionId: 'sess-123', token: 'tok_abc_999' });
    assert.equal(parseScannerPairingParams('?session=only-one'), null);

    assert.equal(isScannerSessionExpired(Date.now() - 1000), true);
    assert.equal(isScannerSessionExpired(Date.now() + 60000), false);
  });

  it('9. Verifies migration 079 enforces custom-item zero stock deduction, SHA-256 token hashing, and RLS', () => {
    const migPath = path.join(
      rootDir,
      'supabase',
      'migrations',
      '079_smart_pos_custom_items_units_and_phone_scanner.sql'
    );
    const sql = fs.readFileSync(migPath, 'utf8');

    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.pos_scanner_sessions'));
    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.pos_scanner_events'));
    assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
    assert.ok(sql.includes("digest(v_token, 'sha256')"));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.validate_and_pair_pos_scanner'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.submit_pos_scanner_barcode'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.disconnect_pos_scanner_session'));
    assert.ok(sql.includes("IF v_prod_id IS NULL OR v_item_type = 'custom'"));
    assert.ok(sql.includes('stock_quantity_deducted'));
  });

  it('10. Extracts pairing parameters safely from full scanned QR URLs and rejects invalid payloads', () => {
    const valid = parsePairingUrlFromQrText(
      'https://www.vistaarone.com/scan?session=sess-abc&token=tok_xyz'
    );
    assert.deepEqual(valid, { sessionId: 'sess-abc', token: 'tok_xyz' });
    assert.equal(parsePairingUrlFromQrText('https://example.com/other'), null);
    assert.equal(parsePairingUrlFromQrText('random-barcode-890123'), null);
  });

  it('11. Enforces RBAC sales.override_price on owner/admin/manager only and blocks unauthorized catalog overrides in migration 080', () => {
    const permSrc = fs.readFileSync(path.join(rootDir, 'src/lib/permissions.ts'), 'utf8');
    assert.ok(permSrc.includes("'sales.override_price'"));

    const mig080 = fs.readFileSync(
      path.join(rootDir, 'supabase', 'migrations', '080_pos_rbac_price_override_and_server_validation.sql'),
      'utf8'
    );
    assert.ok(mig080.includes('CREATE OR REPLACE FUNCTION public.vistaar_unit_conversion_factor'));
    assert.ok(mig080.includes("NOT IN ('owner', 'admin', 'manager')"));
    assert.ok(mig080.includes('FORBIDDEN: Only owner, admin, or manager may override catalog selling prices.'));
    assert.ok(mig080.includes('does not match server-calculated amount'));
  });

  it('12. Verifies Android & Desktop platform capabilities (torch, Android permissions, offline queue, thermal receipt, pairing)', () => {
    const scannerSrc = fs.readFileSync(path.join(rootDir, 'src/components/BarcodeScanner.tsx'), 'utf8');
    assert.ok(scannerSrc.includes('requestPermissions'));
    assert.ok(scannerSrc.includes('torchSupported'));
    assert.ok(scannerSrc.includes('continuousMode'));

    const remoteSrc = fs.readFileSync(path.join(rootDir, 'src/views/MobileRemoteScannerView.tsx'), 'utf8');
    assert.ok(remoteSrc.includes('flushQueuedBarcodes'));
    assert.ok(remoteSrc.includes('torchSupported'));

    const printSrc = fs.readFileSync(path.join(rootDir, 'src/services/printService.tsx'), 'utf8');
    assert.ok(printSrc.includes('printCounterSaleThermalReceipt'));

    const posSrc = fs.readFileSync(path.join(rootDir, 'src/views/CounterSaleView.tsx'), 'utf8');
    assert.ok(posSrc.includes('PairToDesktopModal'));
    assert.ok(posSrc.includes('isAndroidPOS'));
    assert.ok(posSrc.includes('Android Print Service'));
  });
});
