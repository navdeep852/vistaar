import React, { useMemo, useState } from 'react';
import { Search, Package, Plus, AlertTriangle, CheckCircle2, Barcode } from 'lucide-react';
import { Product } from '../types';
import { Modal } from './Modal';
import { QuantityInput } from './QuantityInput';
import {
  getProductDisplayName,
  getProductPartNumber,
  getProductSellingPrice,
  getProductStock,
  rankProductSearchResults,
} from '../lib/productHelpers';
import { formatDisplayUnit, isFractionalUnit } from '../lib/unitConversion';

export interface PosBrowseProductsModalProps {
  isOpen: boolean;
  onClose: () => void;
  products: Product[];
  onSelectProduct: (product: Product, quantity: number) => Promise<void> | void;
  currency?: string;
}

export const PosBrowseProductsModal: React.FC<PosBrowseProductsModalProps> = ({
  isOpen,
  onClose,
  products,
  onSelectProduct,
  currency = '₹',
}) => {
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [addingId, setAddingId] = useState<string | null>(null);

  const categories = useMemo(() => {
    const cats = new Set<string>();
    products.forEach((p) => {
      const cat = String(p.category || '').trim();
      if (cat) cats.add(cat);
    });
    return ['ALL', ...Array.from(cats).sort((a, b) => a.localeCompare(b))];
  }, [products]);

  const filteredProducts = useMemo(() => {
    const byCategory =
      selectedCategory === 'ALL'
        ? products
        : products.filter((p) => String(p.category || '').trim() === selectedCategory);
    if (!query.trim()) return byCategory;
    return rankProductSearchResults(query, byCategory);
  }, [products, query, selectedCategory]);

  const handleAdd = async (product: Product) => {
    const qty = quantities[product.id] && quantities[product.id] > 0 ? quantities[product.id] : 1;
    setAddingId(product.id);
    try {
      await onSelectProduct(product, qty);
    } finally {
      setAddingId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Browse Inventory Products"
      maxWidth="4xl"
    >
      <div className="space-y-4 text-xs">
        {/* Search & Category Controls */}
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by product name, SKU, barcode, or product code..."
              className="w-full pl-9 pr-3 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
            />
          </div>

          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            aria-label="Filter products by category"
            className="px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer"
          >
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat === 'ALL' ? 'All Categories' : cat}
              </option>
            ))}
          </select>
        </div>

        {/* Category Quick Pills */}
        {categories.length > 1 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`px-3 py-1 rounded-full text-[11px] font-bold whitespace-nowrap transition-colors cursor-pointer ${
                  selectedCategory === cat
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {cat === 'ALL' ? 'All Items' : cat}
              </button>
            ))}
          </div>
        )}

        {/* Product List */}
        <div className="max-h-[55vh] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl bg-white dark:bg-slate-900">
          {filteredProducts.length === 0 ? (
            <div className="p-10 text-center space-y-2 text-slate-400">
              <Package className="w-8 h-8 mx-auto opacity-50" />
              <p className="font-bold text-slate-600 dark:text-slate-300">No matching products found</p>
              <p className="text-[11px]">Try another search term or switch category.</p>
            </div>
          ) : (
            filteredProducts.map((product) => {
              const name = getProductDisplayName(product);
              const partNo = getProductPartNumber(product);
              const price = getProductSellingPrice(product);
              const stock = getProductStock(product);
              const unit = formatDisplayUnit(product.unit || 'Piece');
              const isOut = stock <= 0;
              const isLow = !isOut && stock <= (product.minimumStock || 5);
              const fractional = isFractionalUnit(unit);
              const chosenQty = quantities[product.id] ?? 1;

              return (
                <div
                  key={product.id}
                  className={`p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                    isOut
                      ? 'bg-rose-50/30 dark:bg-rose-950/10 opacity-75'
                      : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="min-w-0 space-y-1 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-extrabold text-slate-900 dark:text-slate-100 text-sm truncate">
                        {name}
                      </span>
                      {product.category && (
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-bold">
                          {product.category}
                        </span>
                      )}
                      {isOut ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950/80 text-rose-700 dark:text-rose-300 text-[10px] font-extrabold">
                          <AlertTriangle className="w-3 h-3" />
                          Out of Stock
                        </span>
                      ) : isLow ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/70 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                          Low Stock: {stock} {unit}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold">
                          <CheckCircle2 className="w-3 h-3" />
                          In Stock: {stock} {unit}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                      {partNo && <span className="font-mono">Code: {partNo}</span>}
                      {product.sku && <span className="font-mono">SKU: {product.sku}</span>}
                      {product.barcode && (
                        <span className="inline-flex items-center gap-1 font-mono text-blue-600 dark:text-blue-400">
                          <Barcode className="w-3 h-3" />
                          {product.barcode}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                    <div className="text-left sm:text-right">
                      <span className="block font-black text-slate-900 dark:text-slate-100 text-sm">
                        {currency}{price.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      <span className="text-[10px] text-slate-400 font-semibold">per {unit}</span>
                    </div>

                    {!isOut && (
                      <QuantityInput
                        size="sm"
                        min={fractional ? 0.01 : 1}
                        max={stock}
                        step={fractional ? 0.5 : 1}
                        allowDecimal={fractional}
                        value={chosenQty}
                        onChange={(val) =>
                          setQuantities((prev) => ({
                            ...prev,
                            [product.id]: val,
                          }))
                        }
                        ariaLabel={`Quantity for ${name}`}
                      />
                    )}

                    <button
                      type="button"
                      disabled={isOut || addingId === product.id}
                      onClick={() => handleAdd(product)}
                      className={`px-3.5 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors ${
                        isOut
                          ? 'bg-slate-200 dark:bg-slate-800 text-slate-400 cursor-not-allowed'
                          : 'bg-blue-600 hover:bg-blue-500 text-white cursor-pointer shadow-xs'
                      }`}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{isOut ? 'Out of Stock' : addingId === product.id ? 'Adding...' : 'Add'}</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex justify-between items-center pt-1 text-[11px] text-slate-500 dark:text-slate-400">
          <span>Showing {filteredProducts.length} of {products.length} catalog products</span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs cursor-pointer"
          >
            Done Browsing
          </button>
        </div>
      </div>
    </Modal>
  );
};

export default PosBrowseProductsModal;
