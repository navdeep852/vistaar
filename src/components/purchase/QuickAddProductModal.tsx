import React, { useState, useEffect } from 'react';
import { X, Package, Plus, AlertCircle, Barcode } from 'lucide-react';
import { Product } from '../../types';
import { productService } from '../../services/supabase';
import { showToast } from '../Toast';
import { normalizeBarcode, validateBarcode } from '../../lib/barcodeUtils';

interface QuickAddProductModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialName?: string;
  initialBarcode?: string;
  allowInitialStock?: boolean;
  subtitle?: string;
  onSuccess: (newProduct: Product) => void;
}

export const QuickAddProductModal: React.FC<QuickAddProductModalProps> = ({
  isOpen,
  onClose,
  initialName = '',
  initialBarcode = '',
  allowInitialStock = false,
  subtitle = 'Create item in catalogue and attach.',
  onSuccess,
}) => {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [partNumber, setPartNumber] = useState('');
  const [barcode, setBarcode] = useState('');
  const [unit, setUnit] = useState('Piece');
  const [buyPrice, setBuyPrice] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [initialStock, setInitialStock] = useState('0');
  const [gstRate, setGstRate] = useState('18');
  const [category, setCategory] = useState('General');

  useEffect(() => {
    if (isOpen) {
      setName(initialName);
      setPartNumber('');
      setBarcode(normalizeBarcode(initialBarcode));
      setUnit('Piece');
      setBuyPrice('');
      setSellingPrice('');
      setInitialStock(allowInitialStock ? '1' : '0');
      setGstRate('18');
      setCategory('General');
      setErrorMsg(null);
    }
  }, [isOpen, initialName, initialBarcode, allowInitialStock]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg('Product name is required.');
      return;
    }

    const parsedBuyPrice = parseFloat(buyPrice);
    if (isNaN(parsedBuyPrice) || parsedBuyPrice < 0) {
      setErrorMsg('Please enter a valid Cost / Buy Price.');
      return;
    }

    const barcodeCheck = validateBarcode(barcode);
    if (!barcodeCheck.valid) {
      setErrorMsg(barcodeCheck.error || 'Invalid barcode number.');
      return;
    }

    const parsedSellPrice = sellingPrice ? parseFloat(sellingPrice) : parsedBuyPrice;
    const parsedGstRate = parseFloat(gstRate) || 18;
    const parsedInitialStock = allowInitialStock ? Math.max(0, parseInt(initialStock, 10) || 0) : 0;

    setLoading(true);
    try {
      const res = await productService.createProduct({
        name: trimmedName,
        productName: trimmedName,
        partNumber: partNumber.trim() || undefined,
        productCode: partNumber.trim() || undefined,
        sku: partNumber.trim() || `SKU-${Date.now().toString().slice(-6)}`,
        barcode: barcodeCheck.normalized || undefined,
        category: category,
        unit: unit,
        buyPrice: parsedBuyPrice,
        sellingPrice: parsedSellPrice,
        currentStock: parsedInitialStock,
        minimumStock: 5,
        gstRate: parsedGstRate,
        taxPercent: parsedGstRate,
      } as any);

      if (res.error || !res.product) {
        setErrorMsg(res.error || 'Failed to create product.');
        showToast(res.error || 'Failed to create product.', 'error');
        return;
      }

      showToast(`Product "${res.product.name}" created!`, 'success');
      onSuccess(res.product);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'An error occurred while creating product.');
      showToast(err?.message || 'Failed to create product.', 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden transition-colors">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-950/80">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-blue-50 dark:bg-blue-950/60 rounded-xl text-blue-600 dark:text-blue-400">
              <Package className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">Quick Add New Product</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body Form */}
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {errorMsg && (
            <div className="p-3 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-xl text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Product Name *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Industrial Bearing 6205"
              className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Part No / SKU</label>
              <input
                type="text"
                value={partNumber}
                onChange={(e) => setPartNumber(e.target.value)}
                placeholder="Optional SKU"
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Unit of Measure</label>
              <select
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
              >
                <option value="Piece">Piece / Pcs</option>
                <option value="Box">Box</option>
                <option value="Pack">Pack</option>
                <option value="Kg">Kg</option>
                <option value="Meter">Meter</option>
                <option value="Set">Set</option>
              </select>
            </div>
          </div>

          <div className={allowInitialStock ? 'grid grid-cols-2 gap-3' : ''}>
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Barcode Number</label>
              <div className="relative">
                <Barcode className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={barcode}
                  onChange={(e) => setBarcode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault();
                  }}
                  placeholder="Optional barcode"
                  maxLength={100}
                  className="w-full pl-8 pr-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-mono font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
                />
              </div>
            </div>

            {allowInitialStock && (
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Opening Stock</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={initialStock}
                  onChange={(e) => setInitialStock(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Cost Price (₹) *</label>
              <input
                type="number"
                inputMode="decimal"
                step="any"
                required
                value={buyPrice}
                onChange={(e) => setBuyPrice(e.target.value)}
                placeholder="0.00"
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">Sell Price (₹)</label>
              <input
                type="number"
                inputMode="decimal"
                step="any"
                value={sellingPrice}
                onChange={(e) => setSellingPrice(e.target.value)}
                placeholder="Optional"
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">GST Rate (%)</label>
              <select
                value={gstRate}
                onChange={(e) => setGstRate(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-medium text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-500 focus:outline-none"
              >
                <option value="0">0%</option>
                <option value="5">5%</option>
                <option value="12">12%</option>
                <option value="18">18%</option>
                <option value="40">40%</option>
              </select>
            </div>
          </div>

          <div className="pt-4 flex items-center justify-end gap-3 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-md transition-all cursor-pointer flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>{loading ? 'Creating...' : 'Create & Select'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
