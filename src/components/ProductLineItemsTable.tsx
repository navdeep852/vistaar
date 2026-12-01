import React, { useState, useRef, useEffect } from 'react';
import { Plus, Trash2, AlertCircle, Sparkles, Edit2, RotateCcw } from 'lucide-react';
import { Product } from '../types';
import { ProductAutocomplete } from './ProductAutocomplete';
import { QuantityInput } from './QuantityInput';
import { Modal } from './Modal';
import {
  getProductDisplayName,
  getProductPartNumber,
  getProductSellingPrice,
  getProductTaxRate,
  getProductStock,
  isEmptyLineItem,
  filterValidLineItems,
  applyProductSelectionToLineItems,
} from '../lib/productHelpers';
import {
  RETAIL_UNIT_OPTIONS,
  calculateConvertedUnitPrice,
  calculateStockDeductionQuantity,
  formatDisplayUnit,
  getCompatibleUnits,
  isFractionalUnit,
  roundCurrency,
  roundQuantity,
} from '../lib/unitConversion';
import { showToast } from './Toast';
import { ALLOWED_TAX_RATES } from '../constants/tax';

export { isEmptyLineItem, filterValidLineItems };

export interface LineItemRow {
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

export interface ProductLineItemsTableProps {
  mode: 'invoice' | 'counterSale' | 'quotation';
  items: LineItemRow[];
  onChange: (items: LineItemRow[]) => void;
  currency?: string;
  fallbackProducts?: Product[];
  usesPartNumber?: boolean | null;
  onStockWarning?: (warning: string) => void;
  branchId?: string;
  openCustomTrigger?: number;
  canEditPrice?: boolean;
}

export const ProductLineItemsTable: React.FC<ProductLineItemsTableProps> = ({
  mode,
  items,
  onChange,
  currency = '₹',
  fallbackProducts = [],
  usesPartNumber = false,
  branchId,
  openCustomTrigger,
  canEditPrice = true,
}) => {
  const isCounterSale = mode === 'counterSale';
  const isInvoice = mode === 'invoice' || mode === 'quotation';
  const isQuotation = mode === 'quotation';
  const allowCustom = isQuotation || isCounterSale;
  const showTaxColumn = isInvoice || isCounterSale;
  const taxChoices = Array.from(new Set([0, ...ALLOWED_TAX_RATES])).sort((a, b) => a - b);

  // Custom Product Modal State
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [customTargetIndex, setCustomTargetIndex] = useState<number | null>(null);
  const [customForm, setCustomForm] = useState({
    name: '',
    description: '',
    partNumber: '',
    quantity: 1,
    rate: 0,
    discountAmount: 0,
    taxPercent: isCounterSale ? 0 : 18,
    unit: 'Piece',
  });

  useEffect(() => {
    if (openCustomTrigger && openCustomTrigger > 0) {
      handleOpenCustomModal('');
    }
  }, [openCustomTrigger]);

  // Refs for keyboard focus chaining across rows
  const partNumberInputRefs = useRef<{ [key: number]: HTMLInputElement | null }>({});
  const quantityInputRefs = useRef<{ [key: number]: HTMLInputElement | null }>({});
  const rateInputRefs = useRef<{ [key: number]: HTMLInputElement | null }>({});
  const taxInputRefs = useRef<{ [key: number]: HTMLInputElement | HTMLSelectElement | null }>({});

  // When a new blank row is added, auto-focus its Part Number input
  const pendingFocusIndexRef = useRef<number | null>(null);

  useEffect(() => {
    if (pendingFocusIndexRef.current !== null) {
      const idx = pendingFocusIndexRef.current;
      pendingFocusIndexRef.current = null;
      setTimeout(() => {
        partNumberInputRefs.current[idx]?.focus();
      }, 50);
    }
  }, [items.length]);

  const handleAddItem = () => {
    const newIdx = items.length;
    pendingFocusIndexRef.current = newIdx;

    const newItem: LineItemRow = {
      itemType: 'product',
      productName: '',
      partNumber: '',
      sku: '',
      unit: 'Pcs',
      quantity: 1,
      sellingPrice: 0,
      taxPercent: isInvoice ? 18 : 0,
      discountAmount: 0,
      availableStock: 0,
    };

    onChange([...items, newItem]);
  };

  const handleOpenCustomModal = (initialName: string = '', rowIndex?: number) => {
    setCustomTargetIndex(rowIndex !== undefined ? rowIndex : null);
    if (rowIndex !== undefined && items[rowIndex]?.itemType === 'custom') {
      const row = items[rowIndex];
      setCustomForm({
        name: row.productName,
        description: row.description || '',
        partNumber: row.partNumber || '',
        quantity: row.quantity || 1,
        rate: row.sellingPrice || 0,
        discountAmount: row.discountAmount || 0,
        taxPercent: row.taxPercent ?? (isCounterSale ? 0 : 18),
        unit: row.unit || 'Piece',
      });
    } else {
      setCustomForm({
        name: initialName,
        description: '',
        partNumber: '',
        quantity: 1,
        rate: 0,
        discountAmount: 0,
        taxPercent: isCounterSale ? 0 : 18,
        unit: 'Piece',
      });
    }
    setCustomModalOpen(true);
  };

  const handleSaveCustomProduct = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!customForm.name.trim()) {
      showToast('Product name is required for custom product.', 'error');
      return;
    }

    const customRow: LineItemRow = {
      itemType: 'custom',
      productId: undefined,
      productName: customForm.name.trim(),
      description: customForm.description.trim() || undefined,
      partNumber: customForm.partNumber.trim() || undefined,
      unit: customForm.unit.trim() || 'Piece',
      inventoryUnit: customForm.unit.trim() || 'Piece',
      quantity: Math.max(0.01, roundQuantity(customForm.quantity || 1, 4)),
      sellingPrice: Math.max(0, roundCurrency(customForm.rate || 0)),
      defaultSellingPrice: Math.max(0, roundCurrency(customForm.rate || 0)),
      taxPercent: showTaxColumn ? Math.max(0, customForm.taxPercent ?? 0) : 0,
      discountAmount: Math.max(0, roundCurrency(customForm.discountAmount || 0)),
      availableStock: undefined,
    };

    const updated = [...items];
    if (customTargetIndex !== null && customTargetIndex < updated.length) {
      updated[customTargetIndex] = customRow;
    } else {
      // If last item is blank, replace it; otherwise append
      const lastItem = updated[updated.length - 1];
      if (lastItem && !lastItem.productId && !lastItem.productName) {
        updated[updated.length - 1] = customRow;
      } else {
        updated.push(customRow);
      }
    }

    onChange(updated);
    setCustomModalOpen(false);
    showToast(`Added custom product "${customForm.name.trim()}"`, 'success');
  };

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) {
      // Keep at least one blank row
      onChange([
        {
          itemType: 'product',
          productName: '',
          partNumber: '',
          sku: '',
          unit: 'Pcs',
          quantity: 1,
          sellingPrice: 0,
          taxPercent: isInvoice ? 18 : 0,
          discountAmount: 0,
          availableStock: 0,
        },
      ]);
      return;
    }
    const updated = items.filter((_, i) => i !== index);
    onChange(updated);
  };

  const handleProductSelect = (rowIndex: number, product: Product) => {
    const result = applyProductSelectionToLineItems(items, product, {
      rowIndex,
      isInvoiceTaxEnabled: isInvoice,
      enforceStockCap: false,
    });

    onChange(result.items);

    if (result.action === 'incremented') {
      showToast(
        `"${getProductDisplayName(product)}" is already in the list. Increased quantity to ${result.newQuantity}.`,
        'info'
      );
      setTimeout(() => {
        quantityInputRefs.current[result.targetIndex]?.focus();
      }, 50);
      return;
    }

    // Auto-advance focus to Quantity input
    setTimeout(() => {
      quantityInputRefs.current[result.targetIndex]?.focus();
      quantityInputRefs.current[result.targetIndex]?.select();
    }, 50);
  };

  const handleQuantityChange = (index: number, newQty: number) => {
    const updated = [...items];
    const allowDec = isCounterSale || isFractionalUnit(updated[index]?.unit);
    const clamped = allowDec ? Math.max(0.01, roundQuantity(newQty, 4)) : Math.max(1, Math.round(newQty));
    updated[index] = {
      ...updated[index],
      quantity: clamped,
    };
    onChange(updated);
  };

  const handleUnitChange = (index: number, nextUnit: string) => {
    const updated = [...items];
    const row = updated[index];
    if (!row) return;
    const prevUnit = row.unit || row.inventoryUnit || 'Piece';
    const convertedPrice = calculateConvertedUnitPrice(row.sellingPrice, prevUnit, nextUnit);
    updated[index] = {
      ...row,
      unit: nextUnit,
      sellingPrice: convertedPrice,
    };
    onChange(updated);
  };

  const handleRateChange = (index: number, newRate: number) => {
    const target = items[index];
    const isCatalogItem = Boolean(target?.productId) && target?.itemType !== 'custom';
    if (!canEditPrice && isCatalogItem) return;
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      sellingPrice: Math.max(0, newRate),
    };
    onChange(updated);
  };

  const handleLineDiscountChange = (index: number, newDiscount: number) => {
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      discountAmount: Math.max(0, newDiscount),
    };
    onChange(updated);
  };

  const handleTaxChange = (index: number, newTax: number) => {
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      taxPercent: Math.max(0, Math.min(100, newTax)),
    };
    onChange(updated);
  };

  const handleCustomNameChange = (index: number, newName: string) => {
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      productName: newName,
    };
    onChange(updated);
  };

  const handleCustomDescriptionChange = (index: number, newDesc: string) => {
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      description: newDesc,
    };
    onChange(updated);
  };

  const handlePartNumberChange = (index: number, newPartNo: string) => {
    const updated = [...items];
    updated[index] = {
      ...updated[index],
      partNumber: newPartNo,
    };
    onChange(updated);
  };

  const calculateLineTotal = (item: LineItemRow): number => {
    const lineSubtotal = (item.quantity || 0) * (item.sellingPrice || 0);
    const afterDiscount = Math.max(0, lineSubtotal - (item.discountAmount || 0));
    const taxAmount = showTaxColumn ? (afterDiscount * (item.taxPercent || 0)) / 100 : 0;
    return roundCurrency(afterDiscount + taxAmount);
  };

  return (
    <div className="space-y-4">
      {/* DESKTOP TABLE VIEW (md and up) - Generous vertical clearance */}
      <div className="hidden md:block overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm min-h-[380px]">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="bg-slate-50/80 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800 text-[10px] font-extrabold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
              <th className="py-3.5 px-3.5 w-[220px] xl:w-[260px]">
                Part Number {usesPartNumber ? <span className="text-rose-500">*</span> : ''}
              </th>
              <th className="py-3.5 px-3.5 min-w-[200px]">Product Name</th>
              <th className="py-3.5 px-3 w-[160px] text-center">Qty & Unit</th>
              <th className="py-3.5 px-3 w-[130px] text-right">Rate</th>
              {isCounterSale && <th className="py-3.5 px-2.5 w-[95px] text-right">Disc ({currency})</th>}
              {showTaxColumn && <th className="py-3.5 px-2.5 w-[88px] text-right">Tax (%)</th>}
              <th className="py-3.5 px-3 w-[125px] text-right">Total</th>
              <th className="py-3.5 px-2 w-[45px] text-center"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-medium">
            {items.map((item, idx) => {
              const lineTotal = calculateLineTotal(item);
              const isCustom = item.itemType === 'custom' || (!item.productId && !!item.productName);
              const baseInvUnit = item.inventoryUnit || item.unit || 'Piece';
              const activeUnit = item.unit || baseInvUnit;
              const compatibleUnits = isCustom
                ? Array.from(new Set([activeUnit, ...RETAIL_UNIT_OPTIONS]))
                : getCompatibleUnits(baseInvUnit);
              const deductedInvQty =
                item.productId && !isCustom
                  ? calculateStockDeductionQuantity(item.quantity, activeUnit, baseInvUnit)
                  : 0;
              // Stock depletion check only applies to catalog products in invoice/counterSale mode, NEVER for quotations
              const isStockDepleted =
                !isQuotation &&
                !isCustom &&
                !!item.productId &&
                item.availableStock !== undefined &&
                deductedInvQty > item.availableStock;
              const hasNoProduct = !item.productId && !item.productName;
              const expectedCatalogPrice =
                item.defaultSellingPrice !== undefined
                  ? calculateConvertedUnitPrice(item.defaultSellingPrice, baseInvUnit, activeUnit)
                  : undefined;
              const isPriceOverridden =
                !isCustom &&
                expectedCatalogPrice !== undefined &&
                Math.abs((item.sellingPrice || 0) - expectedCatalogPrice) > 0.01;

              return (
                <tr
                  key={idx}
                  className={`transition-colors ${
                    isStockDepleted
                      ? 'bg-rose-50/50 dark:bg-rose-950/20'
                      : isCustom
                      ? 'bg-amber-50/20 dark:bg-amber-950/10 hover:bg-amber-50/40'
                      : 'hover:bg-slate-50/50 dark:hover:bg-slate-800/30'
                  }`}
                >
                  {/* Column 1: Part Number */}
                  <td className="py-2.5 px-3 align-top">
                    {isCustom ? (
                      <div>
                        <input
                          type="text"
                          value={item.partNumber || ''}
                          onChange={(e) => handlePartNumberChange(idx, e.target.value)}
                          placeholder="Part # (optional)"
                          className="w-full px-2.5 py-1.5 bg-white dark:bg-slate-950 border border-amber-300 dark:border-amber-800/60 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500"
                        />
                        <div className="flex items-center gap-1 mt-1 text-[10px] font-extrabold text-amber-600 dark:text-amber-400">
                          <Sparkles className="w-3 h-3 shrink-0 text-amber-500" />
                          <span>Custom Item</span>
                        </div>
                      </div>
                    ) : (
                      <>
                        <ProductAutocomplete
                          ref={(el) => { partNumberInputRefs.current[idx] = el; }}
                          selectedProductId={item.productId}
                          selectedProductName={item.productName}
                          selectedPartNumber={item.partNumber}
                          onSelectProduct={(p) => handleProductSelect(idx, p)}
                          fallbackProducts={fallbackProducts}
                          currency={currency}
                          placeholder={usesPartNumber ? 'Type part number *' : 'Part # or product...'}
                          prioritizePartNumber={true}
                          allowCustomProduct={allowCustom}
                          onAddCustomProduct={(typed) => handleOpenCustomModal(typed, idx)}
                          branchId={branchId}
                          inputClassName={
                            hasNoProduct
                              ? 'border-slate-300 dark:border-slate-700'
                              : 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/20'
                          }
                          onEnterWithoutSelection={() => {
                            if (item.productId || item.itemType === 'custom') {
                              quantityInputRefs.current[idx]?.focus();
                            }
                          }}
                        />
                        {item.productId && item.partNumber && (
                          <span className="text-[10px] font-mono text-slate-400 dark:text-slate-500 mt-1 block">
                            Code: {item.partNumber}
                          </span>
                        )}
                      </>
                    )}
                  </td>

                  {/* Column 2: Part Name & Live Stock Info */}
                  <td className="py-2.5 px-3 align-top">
                    {isCustom ? (
                      <div className="pt-0.5 space-y-1">
                        <div className="flex items-center justify-between gap-1">
                          <input
                            type="text"
                            value={item.productName}
                            onChange={(e) => handleCustomNameChange(idx, e.target.value)}
                            placeholder="Product Name *"
                            className="w-full px-2 py-1 bg-white dark:bg-slate-950 border border-amber-300 dark:border-amber-800/60 rounded-lg text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-500"
                          />
                          <button
                            type="button"
                            onClick={() => handleOpenCustomModal(item.productName, idx)}
                            title="Edit custom item details"
                            className="p-1 text-amber-600 hover:text-amber-700 dark:text-amber-400 rounded cursor-pointer"
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <input
                          type="text"
                          value={item.description || ''}
                          onChange={(e) => handleCustomDescriptionChange(idx, e.target.value)}
                          placeholder="Optional item description..."
                          className="w-full px-2 py-0.5 bg-transparent border-b border-dashed border-slate-200 dark:border-slate-800 text-[10px] text-slate-500 placeholder:text-slate-400"
                        />
                      </div>
                    ) : (
                      <div className="pt-1.5">
                        <span className="font-extrabold text-slate-900 dark:text-slate-100 text-xs block truncate max-w-[220px]">
                          {item.productName || (
                            <span className="text-slate-400 dark:text-slate-500 italic">Select product...</span>
                          )}
                        </span>
                        {item.productId && (
                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            <span
                              className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                isStockDepleted
                                  ? 'bg-rose-100 dark:bg-rose-950/80 text-rose-700 dark:text-rose-300'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                              }`}
                            >
                              Stock: {item.availableStock ?? 0} {baseInvUnit}
                            </span>
                            {formatDisplayUnit(activeUnit) !== formatDisplayUnit(baseInvUnit) && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300">
                                Deducts {deductedInvQty} {baseInvUnit}
                              </span>
                            )}
                            {isStockDepleted && (
                              <span className="text-[10px] text-rose-600 dark:text-rose-400 font-bold flex items-center gap-0.5">
                                <AlertCircle className="w-3 h-3 shrink-0" />
                                <span>Insufficient!</span>
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </td>

                  {/* Column 3: Quantity & Unit */}
                  <td className="py-2.5 px-3 align-top text-center">
                    <div className="flex flex-col items-center gap-1 pt-0.5">
                      <QuantityInput
                        ref={(el) => { quantityInputRefs.current[idx] = el; }}
                        size="sm"
                        min={isCounterSale || isFractionalUnit(activeUnit) ? 0.01 : 1}
                        step={isFractionalUnit(activeUnit) ? 0.5 : 1}
                        allowDecimal={isCounterSale || isFractionalUnit(activeUnit)}
                        value={item.quantity}
                        onChange={(val) => handleQuantityChange(idx, val)}
                        selectOnFocus={true}
                        ariaLabel={`Quantity for row ${idx + 1}`}
                        onEnter={() => {
                          rateInputRefs.current[idx]?.focus();
                          rateInputRefs.current[idx]?.select();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Tab' && !e.shiftKey) {
                            e.preventDefault();
                            rateInputRefs.current[idx]?.focus();
                            rateInputRefs.current[idx]?.select();
                          }
                        }}
                      />
                      {compatibleUnits.length > 1 ? (
                        <select
                          aria-label={`Unit for row ${idx + 1}`}
                          value={activeUnit}
                          onChange={(e) => handleUnitChange(idx, e.target.value)}
                          className="w-full max-w-[110px] px-1.5 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-bold text-slate-700 dark:text-slate-200 text-center cursor-pointer"
                        >
                          {compatibleUnits.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500">
                          {activeUnit}
                        </span>
                      )}
                    </div>
                  </td>

                  {/* Column 4: Rate */}
                  <td className="py-2.5 px-3 align-top text-right">
                    <div className="inline-flex flex-col items-end w-full max-w-[115px]">
                      <div className="relative w-full">
                        <span className="absolute left-2.5 top-2 text-[11px] font-bold text-slate-400 pointer-events-none">
                          {currency}
                        </span>
                        <input
                          ref={(el) => { rateInputRefs.current[idx] = el; }}
                          type="number"
                          inputMode="decimal"
                          step="0.01"
                          min="0"
                          disabled={!canEditPrice && !isCustom && Boolean(item.productId)}
                          value={item.sellingPrice || ''}
                          onChange={(e) => handleRateChange(idx, parseFloat(e.target.value) || 0)}
                          onFocus={(e) => e.target.select()}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (showTaxColumn) {
                                taxInputRefs.current[idx]?.focus();
                              } else {
                                handleAddItem();
                              }
                            } else if (e.key === 'Tab' && !e.shiftKey) {
                              if (showTaxColumn) {
                                e.preventDefault();
                                taxInputRefs.current[idx]?.focus();
                              }
                            }
                          }}
                          className="w-full pl-6 pr-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                          placeholder="0.00"
                        />
                      </div>
                      {isPriceOverridden && expectedCatalogPrice !== undefined && (
                        <button
                          type="button"
                          onClick={() => handleRateChange(idx, expectedCatalogPrice)}
                          title="Reset to catalog selling price"
                          className="mt-1 inline-flex items-center gap-1 text-[10px] font-bold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                          <span>Catalog: {currency}{expectedCatalogPrice}</span>
                        </button>
                      )}
                    </div>
                  </td>

                  {/* Column 4b: Line Discount (Counter Sale) */}
                  {isCounterSale && (
                    <td className="py-2.5 px-2.5 align-top text-right">
                      <input
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        min="0"
                        value={item.discountAmount || ''}
                        onChange={(e) => handleLineDiscountChange(idx, parseFloat(e.target.value) || 0)}
                        placeholder="0"
                        aria-label={`Discount for row ${idx + 1}`}
                        className="w-full max-w-[80px] px-2 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </td>
                  )}

                  {/* Column 5: Tax (%) */}
                  {showTaxColumn && (
                    <td className="py-2.5 px-2.5 align-top text-right">
                      <div className="relative inline-block w-full max-w-[80px]">
                        <select
                          ref={(el) => { taxInputRefs.current[idx] = el; }}
                          value={item.taxPercent ?? (isCounterSale ? 0 : 18)}
                          onChange={(e) => handleTaxChange(idx, parseFloat(e.target.value) || 0)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddItem();
                            }
                          }}
                          className="w-full px-1.5 py-1.5 bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                        >
                          {taxChoices.map((rate) => (
                            <option key={rate} value={rate}>
                              {rate}%
                            </option>
                          ))}
                        </select>
                      </div>
                    </td>
                  )}

                  {/* Column 6: Line Total */}
                  <td className="py-2.5 px-3 align-top text-right whitespace-nowrap">
                    <div className="pt-2 font-black text-slate-900 dark:text-slate-100 text-xs">
                      {currency}{lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </div>
                  </td>

                  {/* Column 7: Remove Button */}
                  <td className="py-2.5 px-2 align-top text-center">
                    <button
                      type="button"
                      onClick={() => handleRemoveItem(idx)}
                      className="p-1.5 mt-0.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/60 rounded-lg transition-colors cursor-pointer"
                      title="Remove row"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* MOBILE RESPONSIVE CARD VIEW (below md) */}
      <div className="block md:hidden space-y-3">
        {items.map((item, idx) => {
          const lineTotal = calculateLineTotal(item);
          const isCustom = item.itemType === 'custom' || (!item.productId && !!item.productName);
          const baseInvUnit = item.inventoryUnit || item.unit || 'Piece';
          const activeUnit = item.unit || baseInvUnit;
          const compatibleUnits = isCustom
            ? Array.from(new Set([activeUnit, ...RETAIL_UNIT_OPTIONS]))
            : getCompatibleUnits(baseInvUnit);
          const deductedInvQty =
            item.productId && !isCustom
              ? calculateStockDeductionQuantity(item.quantity, activeUnit, baseInvUnit)
              : 0;
          const isStockDepleted =
            !isQuotation &&
            !isCustom &&
            !!item.productId &&
            item.availableStock !== undefined &&
            deductedInvQty > item.availableStock;

          return (
            <div
              key={idx}
              className={`p-4 rounded-2xl border space-y-3 bg-white dark:bg-slate-900 ${
                isStockDepleted
                  ? 'border-rose-300 dark:border-rose-900/60 bg-rose-50/10'
                  : isCustom
                  ? 'border-amber-300 dark:border-amber-900/60 bg-amber-50/10'
                  : 'border-slate-200 dark:border-slate-800'
              }`}
            >
              <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-500">Row #{idx + 1}</span>
                  {isCustom && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/80 text-amber-800 dark:text-amber-300 text-[10px] font-extrabold">
                      <Sparkles className="w-3 h-3" />
                      <span>Custom Product</span>
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => handleRemoveItem(idx)}
                  className="p-1 text-rose-500 hover:bg-rose-50 rounded-lg"
                  title="Remove Item"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>

              {isCustom ? (
                <div className="space-y-2">
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                      Product Name *
                    </label>
                    <input
                      type="text"
                      value={item.productName}
                      onChange={(e) => handleCustomNameChange(idx, e.target.value)}
                      placeholder="Custom Product Name"
                      className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                      Description (Optional)
                    </label>
                    <input
                      type="text"
                      value={item.description || ''}
                      onChange={(e) => handleCustomDescriptionChange(idx, e.target.value)}
                      placeholder="e.g. Model, Color, Specs"
                      className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-medium text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                      Part Number (Optional)
                    </label>
                    <input
                      type="text"
                      value={item.partNumber || ''}
                      onChange={(e) => handlePartNumberChange(idx, e.target.value)}
                      placeholder="e.g. SNY-WH-06"
                      className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                      Part Number / Product {usesPartNumber ? <span className="text-rose-500">*</span> : ''}
                    </label>
                    <ProductAutocomplete
                      selectedProductId={item.productId}
                      selectedProductName={item.productName}
                      selectedPartNumber={item.partNumber}
                      onSelectProduct={(p) => handleProductSelect(idx, p)}
                      fallbackProducts={fallbackProducts}
                      currency={currency}
                      placeholder={usesPartNumber ? 'Type part number *' : 'Part # or product...'}
                      prioritizePartNumber={true}
                      allowCustomProduct={allowCustom}
                      onAddCustomProduct={(typed) => handleOpenCustomModal(typed, idx)}
                      branchId={branchId}
                    />
                  </div>

                  {item.productId && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-slate-800 dark:text-slate-200 truncate mr-2">
                        {item.productName}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                          isStockDepleted
                            ? 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Stock: {item.availableStock ?? 0} {baseInvUnit}
                      </span>
                    </div>
                  )}
                </>
              )}

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                    Quantity & Unit
                  </label>
                  <div className="flex items-center gap-1.5">
                    <QuantityInput
                      size="sm"
                      min={isCounterSale || isFractionalUnit(activeUnit) ? 0.01 : 1}
                      step={isFractionalUnit(activeUnit) ? 0.5 : 1}
                      allowDecimal={isCounterSale || isFractionalUnit(activeUnit)}
                      value={item.quantity}
                      onChange={(val) => handleQuantityChange(idx, val)}
                      selectOnFocus={true}
                    />
                    {compatibleUnits.length > 1 ? (
                      <select
                        value={activeUnit}
                        onChange={(e) => handleUnitChange(idx, e.target.value)}
                        className="px-2 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg text-[11px] font-bold text-slate-800 dark:text-slate-200"
                      >
                        {compatibleUnits.map((u) => (
                          <option key={u} value={u}>
                            {u}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-[11px] font-bold text-slate-500">{activeUnit}</span>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                    Rate ({currency})
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    disabled={!canEditPrice && !isCustom && Boolean(item.productId)}
                    value={item.sellingPrice || ''}
                    onChange={(e) => handleRateChange(idx, parseFloat(e.target.value) || 0)}
                    className="w-full px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right disabled:opacity-60"
                    placeholder="0.00"
                  />
                </div>
              </div>

              {(showTaxColumn || isCounterSale) && (
                <div className="grid grid-cols-3 gap-2 pt-1 items-end">
                  {isCounterSale && (
                    <div>
                      <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                        Disc ({currency})
                      </label>
                      <input
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        min="0"
                        value={item.discountAmount || ''}
                        onChange={(e) => handleLineDiscountChange(idx, parseFloat(e.target.value) || 0)}
                        className="w-full px-2 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right"
                        placeholder="0"
                      />
                    </div>
                  )}
                  {showTaxColumn && (
                    <div>
                      <label className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                        Tax (%)
                      </label>
                      <select
                        value={item.taxPercent ?? (isCounterSale ? 0 : 18)}
                        onChange={(e) => handleTaxChange(idx, parseFloat(e.target.value) || 0)}
                        className="w-full px-2 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right cursor-pointer"
                      >
                        {taxChoices.map((rate) => (
                          <option key={rate} value={rate}>
                            {rate}%
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className={`text-right flex flex-col justify-end ${isCounterSale ? '' : 'col-span-2'}`}>
                    <span className="text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500 mb-1">
                      Line Total
                    </span>
                    <span className="text-sm font-black text-slate-900 dark:text-slate-100">
                      {currency}{lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </div>
                </div>
              )}

              {!showTaxColumn && !isCounterSale && (
                <div className="flex justify-between items-center pt-2 border-t border-slate-100 dark:border-slate-800">
                  <span className="text-xs font-bold text-slate-500">Line Total:</span>
                  <span className="text-sm font-black text-slate-900 dark:text-slate-100">
                    {currency}{lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Row Action Buttons */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-1">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <button
            type="button"
            onClick={handleAddItem}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-0 justify-center px-4 py-2.5 sm:py-2 bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-900/60 rounded-xl text-xs font-extrabold flex items-center gap-2 transition-colors cursor-pointer shadow-sm active:scale-[0.98]"
          >
            <Plus className="w-4 h-4" />
            <span>+ Add Line Item</span>
          </button>

          {allowCustom && (
            <button
              type="button"
              onClick={() => handleOpenCustomModal()}
              className="w-full sm:w-auto min-h-[44px] sm:min-h-0 justify-center px-4 py-2.5 sm:py-2 bg-amber-50 dark:bg-amber-950/60 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 rounded-xl text-xs font-extrabold flex items-center gap-2 transition-colors cursor-pointer shadow-sm active:scale-[0.98]"
            >
              <Sparkles className="w-4 h-4 text-amber-500" />
              <span>{isCounterSale ? '+ Quick Add Custom Product' : '+ Add Custom Product'}</span>
            </button>
          )}
        </div>

        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">
          <span className="font-bold text-slate-700 dark:text-slate-300">
            {items.filter((i) => !isEmptyLineItem(i)).length} active {items.filter((i) => !isEmptyLineItem(i)).length === 1 ? 'item' : 'items'}
          </span>
          <span>({items.length} {items.length === 1 ? 'row' : 'rows'} total)</span>
          {items.some((i) => isEmptyLineItem(i)) && (
            <span className="text-amber-600 dark:text-amber-400 font-semibold bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded-md border border-amber-200 dark:border-amber-900/50">
              {items.filter((i) => isEmptyLineItem(i)).length} unused empty {items.filter((i) => isEmptyLineItem(i)).length === 1 ? 'row' : 'rows'} will be auto-ignored
            </span>
          )}
        </div>
      </div>

      {/* CUSTOM PRODUCT MODAL */}
      <Modal
        isOpen={customModalOpen}
        onClose={() => setCustomModalOpen(false)}
        title={
          customTargetIndex !== null
            ? 'Edit Custom Item'
            : isCounterSale
            ? 'Quick Add Custom Product to Bill'
            : 'Add Custom Quotation Product'
        }
        maxWidth="lg"
      >
        <form onSubmit={handleSaveCustomProduct} className="space-y-4 py-1 text-xs">
          <div className="bg-amber-50 dark:bg-amber-950/40 p-3 rounded-xl border border-amber-200 dark:border-amber-900/60 text-amber-800 dark:text-amber-300">
            <p className="font-bold flex items-center gap-1.5 text-xs">
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span>Non-Inventory Item (Bill Only)</span>
            </p>
            <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-0.5">
              This custom item is billed only on this transaction. It does not create catalog records or deduct inventory stock.
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                Product Name <span className="text-rose-500">*</span>
              </label>
              <input
                type="text"
                autoFocus
                required
                value={customForm.name}
                onChange={(e) => setCustomForm({ ...customForm, name: e.target.value })}
                placeholder="e.g. Loose Rice / Misc Hardware"
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Unit <span className="text-rose-500">*</span>
                </label>
                <select
                  value={RETAIL_UNIT_OPTIONS.includes(customForm.unit as any) ? customForm.unit : '__custom__'}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val !== '__custom__') {
                      setCustomForm({ ...customForm, unit: val });
                    }
                  }}
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100"
                >
                  {RETAIL_UNIT_OPTIONS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Part / Item Code (Optional)
                </label>
                <input
                  type="text"
                  value={customForm.partNumber}
                  onChange={(e) => setCustomForm({ ...customForm, partNumber: e.target.value })}
                  placeholder="Optional code"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Quantity <span className="text-rose-500">*</span>
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  required
                  value={customForm.quantity || ''}
                  onChange={(e) =>
                    setCustomForm({
                      ...customForm,
                      quantity: Math.max(0.01, parseFloat(e.target.value) || 0),
                    })
                  }
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-center"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Selling Price ({currency}) <span className="text-rose-500">*</span>
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  value={customForm.rate || ''}
                  onChange={(e) =>
                    setCustomForm({
                      ...customForm,
                      rate: Math.max(0, parseFloat(e.target.value) || 0),
                    })
                  }
                  placeholder="0.00"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Discount ({currency})
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={customForm.discountAmount || ''}
                  onChange={(e) =>
                    setCustomForm({
                      ...customForm,
                      discountAmount: Math.max(0, parseFloat(e.target.value) || 0),
                    })
                  }
                  placeholder="0.00"
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                  Tax / GST (%)
                </label>
                <select
                  value={customForm.taxPercent}
                  onChange={(e) =>
                    setCustomForm({ ...customForm, taxPercent: parseFloat(e.target.value) || 0 })
                  }
                  className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 text-right cursor-pointer"
                >
                  {taxChoices.map((rate) => (
                    <option key={rate} value={rate}>
                      {rate}%
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase text-slate-600 dark:text-slate-400 mb-1">
                Description (Optional)
              </label>
              <input
                type="text"
                value={customForm.description}
                onChange={(e) => setCustomForm({ ...customForm, description: e.target.value })}
                placeholder="e.g. Loose rice / Brand / Specs"
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            {/* Calculated Total Card */}
            <div className="p-3 bg-slate-100 dark:bg-slate-800/60 rounded-xl flex items-center justify-between text-xs">
              <span className="font-bold text-slate-600 dark:text-slate-400">Calculated Line Total:</span>
              <span className="font-black text-sm text-slate-900 dark:text-slate-100">
                {currency}
                {(() => {
                  const gross = (customForm.quantity || 0) * (customForm.rate || 0);
                  const afterDisc = Math.max(0, gross - (customForm.discountAmount || 0));
                  const afterTax = afterDisc * (1 + (customForm.taxPercent || 0) / 100);
                  return afterTax.toLocaleString('en-IN', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  });
                })()}
              </span>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setCustomModalOpen(false)}
              className="px-4 py-2 text-slate-600 dark:text-slate-300 font-bold rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white font-bold rounded-xl shadow-md shadow-blue-600/30 cursor-pointer"
            >
              {customTargetIndex !== null ? 'Update Item' : 'Add to Bill'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export default ProductLineItemsTable;
