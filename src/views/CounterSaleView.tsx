import React, { useState, useEffect } from 'react';
import {
  ShoppingBag,
  Plus,
  Search,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Calendar,
  User,
  Phone,
  FileText,
  Trash2,
  Eye,
  X,
  DollarSign,
  Boxes,
  ArrowRight,
  RefreshCw,
  Ban,
  Tag,
  Save,
  ArrowLeft,
  Info,
  Check,
  AlertCircle,
  Clock,
  Download,
  Printer,
  Barcode,
  Camera,
  Smartphone,
  Sparkles,
  Wifi,
  QrCode,
  Share2,
  Receipt,
} from 'lucide-react';
import { DocumentRenderer, DocumentRendererProps } from '../components/DocumentRenderer';
import {
  normalizeCounterSaleToDocument,
  documentDataToRendererProps,
} from '../services/document/documentData';
import { saveDocumentPdf } from '../services/document/pdfService';
import { printDocument, printCounterSaleThermalReceipt } from '../services/printService';
import { platformPrintService, getPlatformInfo } from '../platform';
import { hasCurrentUserPermission } from '../lib/permissions';
import { auditLogService } from '../services/supabase/auditLogService';
import { counterSaleService, productService, customerService, inventoryService } from '../services/supabase';
import {
  CounterSale,
  CounterSaleItem,
  Product,
  Customer,
  StockMovement,
} from '../types';
import { Modal } from '../components/Modal';
import { showToast } from '../components/Toast';
import { DedicatedWorkspace } from '../components/DedicatedWorkspace';
import { PhoneInput } from '../components/PhoneInput';
import { ScrollableTable } from '../components/ScrollableTable';
import { QuantityInput } from '../components/QuantityInput';
import { ProductAutocomplete } from '../components/ProductAutocomplete';
import { ProductLineItemsTable, LineItemRow, isEmptyLineItem } from '../components/ProductLineItemsTable';
import { validateIndianPhoneNumber, isValidIndianPhoneNumber, normalizeIndianPhoneNumber, formatIndianPhoneNumber } from '../lib/phoneUtils';
import { useBranch } from '../context/BranchContext';
import { CounterSaleDetailsModal } from '../components/CounterSaleDetailsModal';
import { store } from '../services/store';
import { getIstTodayString, normalizeToYyyyMmDd } from '../lib/dateRange';
import { BarcodeScanner, BarcodeScanOutcome } from '../components/BarcodeScanner';
import { QuickAddProductModal } from '../components/purchase/QuickAddProductModal';
import { PosBrowseProductsModal } from '../components/PosBrowseProductsModal';
import { ConnectPhoneScannerModal } from '../components/ConnectPhoneScannerModal';
import { PairToDesktopModal } from '../components/PairToDesktopModal';
import {
  phoneScannerService,
  PosScannerPairingSession,
} from '../services/supabase/phoneScannerService';
import { PhoneScannerSessionStatus } from '../lib/phoneScannerUtils';
import {
  calculateConvertedUnitPrice,
  calculateStockDeductionQuantity,
  formatDisplayUnit,
  roundCurrency,
  roundQuantity,
} from '../lib/unitConversion';
import {
  normalizeBarcode,
  findProductByBarcode as findBarcodeProductInList,
  isDuplicateScanWithinCooldown,
} from '../lib/barcodeUtils';
import {
  applyProductSelectionToLineItems,
  getProductDisplayName,
  getProductStock,
} from '../lib/productHelpers';

type DateFilterType = 'ALL' | 'TODAY' | 'WEEK' | 'MONTH';

interface CounterSaleViewProps {
  onNavigateTab?: (tab: string) => void;
  activeTab?: string;
}

export const CounterSaleView: React.FC<CounterSaleViewProps> = ({
  onNavigateTab,
  activeTab,
}) => {
  const { currentBranch, isBranchReady, isLoadingBranches } = useBranch();

  // Store Collections
  const [sales, setSales] = useState<CounterSale[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [metrics, setMetrics] = useState({ todayTotal: 0, todayCount: 0, monthTotal: 0, netSales: 0, totalTransactions: 0, totalDiscounts: 0 });

  // View & Mode State
  const [isCreatingSale, setIsCreatingSale] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [dateFilter, setDateFilter] = useState<DateFilterType>('ALL');

  // Workspace Modals state
  const [reviewModalOpen, setReviewModalOpen] = useState(false);
  const [successModalOpen, setSuccessModalOpen] = useState(false);
  const [detailsModalOpen, setDetailsModalOpen] = useState(false);
  const [stockMovementModalOpen, setStockMovementModalOpen] = useState(false);
  const [discardModalOpen, setDiscardModalOpen] = useState(false);
  const [invoicePreviewModalOpen, setInvoicePreviewModalOpen] = useState(false);
  const [selectedSaleForInvoice, setSelectedSaleForInvoice] = useState<CounterSale | null>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  // Form State: New Counter Sale Workspace
  const [custName, setCustName] = useState('Walk-in Customer');
  const [custPhone, setCustPhone] = useState('');
  const [custPhoneError, setCustPhoneError] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [saleDate, setSaleDate] = useState(getIstTodayString());
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [estimateRef, setEstimateRef] = useState('');
  const [discountType, setDiscountType] = useState<'fixed' | 'percentage'>('fixed');
  const [discountValue, setDiscountValue] = useState<string>('');
  const [notes, setNotes] = useState('');

  // Payment Settlement State
  const [paymentMethod, setPaymentMethod] = useState<'Cash' | 'UPI' | 'Bank Transfer' | 'Card' | 'Cheque' | 'Credit / Udhari' | 'Other'>('Cash');
  const [amountReceivedStr, setAmountReceivedStr] = useState<string>('');
  const [paymentRef, setPaymentRef] = useState<string>('');
  const [paymentNotes, setPaymentNotes] = useState<string>('');

  // Line Items State
  const [lineItems, setLineItems] = useState<LineItemRow[]>([]);
  const lineItemsRef = React.useRef<LineItemRow[]>([]);
  const [usesPartNumber, setUsesPartNumber] = useState<boolean>(false);
  const [productSearch, setProductSearch] = useState('');

  // Barcode Scanning State (Camera + USB/Bluetooth Hardware + Remote Phone Scanner)
  const [scannerOpen, setScannerOpen] = useState(false);
  const [browseProductsOpen, setBrowseProductsOpen] = useState(false);
  const [customItemTrigger, setCustomItemTrigger] = useState(0);
  const [hardwareBarcodeInput, setHardwareBarcodeInput] = useState('');
  const [unknownBarcodePrompt, setUnknownBarcodePrompt] = useState<string | null>(null);
  const [quickRegisterBarcode, setQuickRegisterBarcode] = useState<string | null>(null);
  const hardwareBarcodeInputRef = React.useRef<HTMLInputElement | null>(null);
  const lastHardwareScanRef = React.useRef<{ barcode: string; timestamp: number } | null>(null);
  const section3Ref = React.useRef<HTMLDivElement | null>(null);
  const lineItemsWrapperRef = React.useRef<HTMLDivElement | null>(null);

  // Remote Phone Scanner Pairing State
  const platformInfo = getPlatformInfo();
  const isAndroidPOS = platformInfo.isAndroid || platformInfo.isNativeMobile;
  const canOverridePrice = hasCurrentUserPermission('sales.override_price');

  const [phoneScannerModalOpen, setPhoneScannerModalOpen] = useState(false);
  const [pairToDesktopOpen, setPairToDesktopOpen] = useState(false);
  const [phoneSession, setPhoneSession] = useState<PosScannerPairingSession | null>(null);
  const [phoneSessionStatus, setPhoneSessionStatus] = useState<PhoneScannerSessionStatus>('disconnected');
  const [phoneSyncHealth, setPhoneSyncHealth] = useState<'realtime' | 'polling' | 'reconnecting'>('realtime');
  const [phoneConnectedDevice, setPhoneConnectedDevice] = useState<string | undefined>(undefined);
  const [phoneScannedCount, setPhoneScannedCount] = useState(0);
  const [phoneLastBarcode, setPhoneLastBarcode] = useState<string | undefined>(undefined);
  const [isCreatingPhoneSession, setIsCreatingPhoneSession] = useState(false);
  const [phoneScannerError, setPhoneScannerError] = useState<string | null>(null);
  const handleBarcodeLookupRef = React.useRef<(rawCode: string) => Promise<BarcodeScanOutcome>>(async () => ({
    status: 'error',
    barcode: '',
    message: 'Not initialized',
  }));

  useEffect(() => {
    lineItemsRef.current = lineItems;
  }, [lineItems]);

  useEffect(() => {
    if (!isCreatingSale) {
      setScannerOpen(false);
      setBrowseProductsOpen(false);
      setPhoneScannerModalOpen(false);
      setPairToDesktopOpen(false);
      if (phoneSession && (phoneSessionStatus === 'waiting' || phoneSessionStatus === 'connected')) {
        phoneScannerService.disconnectPairingSession(phoneSession.sessionId).catch(() => {});
        setPhoneSessionStatus('disconnected');
        setPhoneSession(null);
      }
    }
  }, [isCreatingSale]);

  // Desktop keyboard shortcuts: F2 focuses barcode scanner input, F3 opens Browse Products
  useEffect(() => {
    if (!isCreatingSale || isAndroidPOS) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        hardwareBarcodeInputRef.current?.focus();
      } else if (e.key === 'F3') {
        e.preventDefault();
        setBrowseProductsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isCreatingSale, isAndroidPOS]);

  useEffect(() => {
    if (!phoneSession?.sessionId) return;
    if (phoneSessionStatus === 'disconnected' || phoneSessionStatus === 'expired') return;

    const unsubscribe = phoneScannerService.subscribeToPairingSession(
      phoneSession.sessionId,
      phoneSession.expiresAt,
      {
        onStatusChange: (nextStatus, deviceLabel) => {
          setPhoneSessionStatus(nextStatus);
          if (deviceLabel) setPhoneConnectedDevice(deviceLabel);
        },
        onBarcodeReceived: (event) => {
          setPhoneScannedCount((c) => c + 1);
          setPhoneLastBarcode(event.barcode);
          handleBarcodeLookupRef.current(event.barcode);
        },
        onConnectionHealthChange: (health) => {
          setPhoneSyncHealth(health);
        },
      }
    );

    return () => {
      unsubscribe();
    };
  }, [phoneSession?.sessionId, phoneSession?.expiresAt, phoneSessionStatus]);

  // Active Target Records
  const [createdSale, setCreatedSale] = useState<CounterSale | null>(null);
  const [activeSale, setActiveSale] = useState<CounterSale | null>(null);
  const [activeStockMovements, setActiveStockMovements] = useState<StockMovement[]>([]);
  const [mobileViewMode, setMobileViewMode] = useState<'table' | 'cards'>(() =>
    getPlatformInfo().isNativeMobile ? 'cards' : 'table'
  );

  const refreshData = async () => {
    const effectiveBranchId = currentBranch?.id;
    const [saleRes, prodRes, custRes, m, invRes] = await Promise.all([
      counterSaleService.getCounterSales({ branchId: effectiveBranchId }),
      productService.getProducts({ branchId: effectiveBranchId }),
      customerService.getCustomers(),
      counterSaleService.getCounterSaleMetrics({ branchId: effectiveBranchId }),
      inventoryService.getInventorySettings(),
    ]);

    setSales(saleRes.data || []);
    setProducts(prodRes.data || []);
    setCustomers(custRes.data || []);
    setMetrics(m);
    if (invRes.data?.usesPartNumber !== undefined && invRes.data?.usesPartNumber !== null) {
      setUsesPartNumber(invRes.data.usesPartNumber);
    }
  };

  useEffect(() => {
    if (!isBranchReady && isLoadingBranches) {
      return;
    }
    refreshData();
    const handleRefresh = () => refreshData();
    window.addEventListener('vistaar:branch_changed', handleRefresh);
    window.addEventListener('vistaar:stock_transferred', handleRefresh);
    window.addEventListener('vistaar:branch_inventory_updated', handleRefresh);
    window.addEventListener('vistaar:refresh-dashboard', handleRefresh);
    const unsubscribe = store.subscribe(() => {
      refreshData();
    });
    return () => {
      window.removeEventListener('vistaar:branch_changed', handleRefresh);
      window.removeEventListener('vistaar:stock_transferred', handleRefresh);
      window.removeEventListener('vistaar:branch_inventory_updated', handleRefresh);
      window.removeEventListener('vistaar:refresh-dashboard', handleRefresh);
      unsubscribe();
    };
  }, [currentBranch?.id, isBranchReady, isLoadingBranches]);

  // Format Helpers
  const formatCurrency = (val: number) => {
    return `₹${val.toLocaleString('en-IN')}`;
  };

  const formatDate = (dateStr: string) => {
    if (!dateStr) return '';
    try {
      const d = new Date(dateStr.includes('T') ? dateStr : `${dateStr}T00:00:00`);
      return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    } catch {
      return dateStr;
    }
  };

  const handleOpenWorkspaceWithAction = (
    action?: 'scan' | 'browse' | 'custom' | 'connect_phone'
  ) => {
    setCustName('Walk-in Customer');
    setCustPhone('');
    setSelectedCustomerId('');
    setSaleDate(getIstTodayString());
    setInvoiceNumber(counterSaleService.generateNextInvoiceNumber());
    setEstimateRef('');
    setDiscountType('fixed');
    setDiscountValue('');
    setNotes('');
    const initialRows: LineItemRow[] = [
      {
        productName: '',
        partNumber: '',
        sku: '',
        unit: 'Pcs',
        quantity: 1,
        sellingPrice: 0,
        taxPercent: 0,
        discountAmount: 0,
        availableStock: 0,
      },
    ];
    setLineItems(initialRows);
    lineItemsRef.current = initialRows;
    setUnknownBarcodePrompt(null);
    setHardwareBarcodeInput('');
    setScannerOpen(action === 'scan');
    setBrowseProductsOpen(action === 'browse');
    setIsCreatingSale(true);
    if (action === 'custom') {
      setTimeout(() => setCustomItemTrigger((c) => c + 1), 60);
    } else if (action === 'connect_phone') {
      setTimeout(() => {
        void handleOpenPhoneScannerModal();
      }, 60);
    }
  };

  // Handlers: Open Full-Screen Counter Sale Workspace
  const handleOpenWorkspace = () => {
    handleOpenWorkspaceWithAction();
  };

  // Canonical POS product addition handler shared by Camera Scanner, Browse Products, Phone Scanner & USB/Bluetooth Scanner
  const handleSelectProduct = async (product: Product, requestedQuantity?: number): Promise<BarcodeScanOutcome> => {
    const displayName = getProductDisplayName(product);
    const barcodeStr = normalizeBarcode(product.barcode);
    let availableStock = getProductStock(product);

    // Verify authoritative branch stock online when available
    try {
      const liveStock = await productService.getProductAvailableStock(product.id, currentBranch?.id);
      if (typeof liveStock === 'number' && !isNaN(liveStock)) {
        availableStock = liveStock;
      }
    } catch {
      // Fall back to preloaded product stock if offline
    }

    const enrichedProduct: Product = {
      ...product,
      currentStock: availableStock,
    };

    const result = applyProductSelectionToLineItems(lineItemsRef.current, enrichedProduct, {
      isInvoiceTaxEnabled: false,
      enforceStockCap: true,
      requestedQuantity,
    });

    if (result.action === 'rejected_out_of_stock') {
      const msg = `"${displayName}" is out of stock (0 available in this branch).`;
      showToast(msg, 'error');
      return {
        status: 'out_of_stock',
        barcode: barcodeStr,
        productName: displayName,
        message: msg,
      };
    }

    if (result.action === 'rejected_insufficient_stock') {
      const msg = `Cannot add more "${displayName}" — only ${result.availableStock} ${product.unit || 'Piece'} available in stock.`;
      showToast(msg, 'error');
      return {
        status: 'out_of_stock',
        barcode: barcodeStr,
        productName: displayName,
        quantity: result.newQuantity,
        message: msg,
      };
    }

    lineItemsRef.current = result.items;
    setLineItems(result.items);
    setUnknownBarcodePrompt(null);

    const msg =
      result.action === 'incremented'
        ? `"${displayName}" quantity updated to ${result.newQuantity}.`
        : `Added "${displayName}" to POS cart (Qty: ${result.newQuantity}).`;
    showToast(msg, result.action === 'incremented' ? 'info' : 'success');

    return {
      status: result.action,
      barcode: barcodeStr,
      productName: displayName,
      quantity: result.newQuantity,
      message: msg,
    };
  };

  // Shared lookup handler for Camera BarcodeScanner, Remote Phone Scanner, and USB/Bluetooth keyboard scanners
  const handleBarcodeLookup = async (rawCode: string): Promise<BarcodeScanOutcome> => {
    const normalized = normalizeBarcode(rawCode);
    if (!normalized) {
      return {
        status: 'error',
        barcode: '',
        message: 'Empty barcode received.',
      };
    }

    let matched = findBarcodeProductInList(products, normalized);
    if (!matched) {
      const lookupRes = await productService.findProductByBarcode(normalized, currentBranch?.id);
      if (lookupRes.product) {
        matched = lookupRes.product;
      }
    }

    if (!matched) {
      setUnknownBarcodePrompt(normalized);
      const msg = `No product in this workspace matches barcode "${normalized}". Register it manually or search catalog.`;
      showToast(`Unknown Barcode: ${normalized}`, 'error');
      return {
        status: 'unknown',
        barcode: normalized,
        message: msg,
      };
    }

    const outcome = await handleSelectProduct(matched);
    return {
      ...outcome,
      barcode: outcome.barcode || normalized,
    };
  };

  useEffect(() => {
    handleBarcodeLookupRef.current = handleBarcodeLookup;
  });

  const handleStartPhoneScannerSession = async () => {
    setIsCreatingPhoneSession(true);
    setPhoneScannerError(null);
    if (phoneSession && (phoneSessionStatus === 'waiting' || phoneSessionStatus === 'connected')) {
      await phoneScannerService.disconnectPairingSession(phoneSession.sessionId).catch(() => {});
    }

    const res = await phoneScannerService.createPairingSession(currentBranch?.id, 15);
    setIsCreatingPhoneSession(false);

    if (!res.success || !res.session) {
      setPhoneScannerError(res.error || 'Unable to start phone scanner session.');
      setPhoneSessionStatus('disconnected');
      return;
    }

    setPhoneSession(res.session);
    setPhoneSessionStatus(res.session.status);
    setPhoneConnectedDevice(undefined);
    setPhoneScannedCount(0);
    setPhoneLastBarcode(undefined);
  };

  const handleOpenPhoneScannerModal = async () => {
    setPhoneScannerModalOpen(true);
    if (!phoneSession || phoneSessionStatus === 'disconnected' || phoneSessionStatus === 'expired') {
      await handleStartPhoneScannerSession();
    }
  };

  const handleDisconnectPhoneScanner = async () => {
    if (phoneSession) {
      await phoneScannerService.disconnectPairingSession(phoneSession.sessionId);
    }
    setPhoneSessionStatus('disconnected');
    setPhoneSession(null);
    setPhoneConnectedDevice(undefined);
    showToast('Phone scanner disconnected', 'info');
  };

  const handleHardwareBarcodeSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = normalizeBarcode(hardwareBarcodeInput);
    if (!cleaned) return;

    setHardwareBarcodeInput('');

    // Brief 600ms debounce to ignore accidental double-Enter bursts from hardware scanners
    if (isDuplicateScanWithinCooldown(lastHardwareScanRef.current, cleaned, 600)) {
      return;
    }
    lastHardwareScanRef.current = { barcode: cleaned, timestamp: Date.now() };

    await handleBarcodeLookup(cleaned);
    hardwareBarcodeInputRef.current?.focus();
  };

  const handleFallbackToManualSearch = () => {
    lineItemsWrapperRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      const inputs = lineItemsWrapperRef.current?.querySelectorAll('input[type="text"], input:not([type="number"])');
      if (inputs) {
        for (const el of Array.from(inputs)) {
          const inputEl = el as HTMLInputElement;
          if (inputEl.offsetParent !== null) {
            inputEl.focus();
            break;
          }
        }
      }
    }, 150);
  };

  // Handlers: Cancel / Close Workspace with Unsaved Check
  const handleCancelWorkspace = () => {
    const isFormModified =
      lineItems.length > 0 ||
      custName !== 'Walk-in Customer' ||
      custPhone !== '' ||
      estimateRef !== '' ||
      discountValue !== '' ||
      notes !== '';

    if (isFormModified) {
      setDiscardModalOpen(true);
    } else {
      setIsCreatingSale(false);
    }
  };


  // Calculations (ignores empty rows; supports custom items, line discounts, GST & fractional quantities)
  const validLineItems = lineItems.filter((i) => !isEmptyLineItem(i));
  const subtotal = roundCurrency(
    validLineItems.reduce((acc, item) => acc + (item.quantity || 0) * (item.sellingPrice || 0), 0)
  );
  const lineDiscountTotal = roundCurrency(
    validLineItems.reduce((acc, item) => acc + Math.max(0, Number(item.discountAmount) || 0), 0)
  );
  const netAfterLineDiscounts = roundCurrency(Math.max(0, subtotal - lineDiscountTotal));
  const taxAmount = roundCurrency(
    validLineItems.reduce((acc, item) => {
      const lineGross = (item.quantity || 0) * (item.sellingPrice || 0);
      const lineNet = Math.max(0, lineGross - Math.max(0, Number(item.discountAmount) || 0));
      return acc + (lineNet * Math.max(0, Number(item.taxPercent) || 0)) / 100;
    }, 0)
  );
  const rawDiscountVal = parseFloat(discountValue) || 0;
  let billDiscountAmount = 0;
  if (discountType === 'percentage') {
    billDiscountAmount = roundCurrency((netAfterLineDiscounts * rawDiscountVal) / 100);
  } else {
    billDiscountAmount = roundCurrency(rawDiscountVal);
  }
  const discountAmount = roundCurrency(lineDiscountTotal + billDiscountAmount);
  const finalTotal = roundCurrency(Math.max(0, subtotal - discountAmount + taxAmount));

  // Settlement Calculations
  const isCredit = paymentMethod === 'Credit / Udhari';
  const amountReceived = isCredit
    ? 0
    : amountReceivedStr === ''
    ? finalTotal
    : Math.max(0, parseFloat(amountReceivedStr) || 0);
  const balanceAmount = roundCurrency(Math.max(0, finalTotal - amountReceived));

  // Validation Check
  const validationErrors: string[] = [];
  if (!invoiceNumber.trim()) validationErrors.push('Invoice Number is required.');
  if (!counterSaleService.isInvoiceNumberUnique(invoiceNumber)) {
    validationErrors.push(`Invoice number "${invoiceNumber}" already exists.`);
  }

  if (validLineItems.length === 0) {
    validationErrors.push('Select at least one product or add a custom item for the sale.');
  }

  const aggregatedStockDemand = new Map<string, { requested: number; available?: number; unit: string; name: string }>();

  validLineItems.forEach((item, idx) => {
    const isCustom = item.itemType === 'custom' || !item.productId;
    if (!item.productId && item.itemType !== 'custom' && item.productName?.trim()) {
      validationErrors.push(`Row ${idx + 1} has not selected a valid catalog product or custom item.`);
    }
    if (!item.productName?.trim()) {
      validationErrors.push(`Row ${idx + 1} requires a product name.`);
    }
    if ((item.quantity || 0) <= 0) {
      validationErrors.push(`Quantity for "${item.productName || `Row ${idx + 1}`}" must be greater than 0.`);
    }
    if ((item.sellingPrice ?? 0) < 0) {
      validationErrors.push(`Selling price for "${item.productName || `Row ${idx + 1}`}" cannot be negative.`);
    }
    if (!isCustom && item.productId && item.defaultSellingPrice !== undefined && !canOverridePrice) {
      const baseInvUnit = item.inventoryUnit || item.unit || 'Piece';
      const activeUnit = item.unit || baseInvUnit;
      const expectedCatalog = calculateConvertedUnitPrice(
        item.defaultSellingPrice,
        baseInvUnit,
        activeUnit
      );
      if (Math.abs((item.sellingPrice || 0) - expectedCatalog) > 1.0) {
        validationErrors.push(
          `Selling price override for "${item.productName}" requires Manager, Admin, or Owner permission.`
        );
      }
    }
    if (!isCustom && item.productId) {
      const baseInvUnit = item.inventoryUnit || item.unit || 'Piece';
      const deductQty = calculateStockDeductionQuantity(
        item.quantity,
        item.unit || baseInvUnit,
        baseInvUnit
      );
      const existingDemand = aggregatedStockDemand.get(item.productId) || {
        requested: 0,
        available: item.availableStock,
        unit: baseInvUnit,
        name: item.productName,
      };
      existingDemand.requested = roundQuantity(existingDemand.requested + deductQty, 4);
      if (item.availableStock !== undefined) {
        existingDemand.available = item.availableStock;
      }
      aggregatedStockDemand.set(item.productId, existingDemand);
    }
  });

  aggregatedStockDemand.forEach(({ requested, available, unit, name }) => {
    if (available !== undefined && requested > available) {
      validationErrors.push(
        `Insufficient stock for "${name}". Requested ${requested} ${unit}, but only ${available} ${unit} available.`
      );
    }
  });

  if (discountAmount > subtotal) {
    validationErrors.push(`Discount (${formatCurrency(discountAmount)}) cannot exceed Subtotal.`);
  }

  if (!isCredit && amountReceived > finalTotal + 0.01) {
    validationErrors.push(`Amount received (${formatCurrency(amountReceived)}) cannot exceed Final Total (${formatCurrency(finalTotal)}).`);
  }

  // Open Pre-Submission Review Modal
  const handleOpenReviewModal = async () => {
    if (custPhone && !isValidIndianPhoneNumber(custPhone, false)) {
      setCustPhoneError('Enter a valid 10-digit mobile number starting with 6–9.');
      document.getElementById('counter-sale-phone')?.focus();
      return;
    } else {
      setCustPhoneError('');
    }

    if (validationErrors.length > 0) {
      showToast(validationErrors[0], 'error');
      return;
    }

    // Revalidate authoritative stock live before opening modal (for catalog items in converted base units)
    try {
      let hasShortage = false;
      const freshMap = new Map<string, number>();
      const refreshedItems = await Promise.all(
        lineItems.map(async (item) => {
          if (!item.productId || item.itemType === 'custom') return item;
          let freshStock = freshMap.get(item.productId);
          if (freshStock === undefined) {
            freshStock = await productService.getProductAvailableStock(item.productId, currentBranch?.id);
            freshMap.set(item.productId, freshStock);
          }
          return { ...item, availableStock: freshStock };
        })
      );
      setLineItems(refreshedItems);

      const liveDemand = new Map<string, { req: number; avail: number; unit: string; name: string }>();
      for (const item of refreshedItems) {
        if (!item.productId || item.itemType === 'custom' || isEmptyLineItem(item)) continue;
        const baseUnit = item.inventoryUnit || item.unit || 'Piece';
        const deductQty = calculateStockDeductionQuantity(item.quantity, item.unit || baseUnit, baseUnit);
        const cur = liveDemand.get(item.productId) || {
          req: 0,
          avail: item.availableStock ?? 0,
          unit: baseUnit,
          name: item.productName,
        };
        cur.req = roundQuantity(cur.req + deductQty, 4);
        liveDemand.set(item.productId, cur);
      }

      for (const { req, avail, unit, name } of liveDemand.values()) {
        if (req > avail) {
          hasShortage = true;
          showToast(
            `Authoritative stock for "${name}" is ${avail} ${unit}. Requested ${req} ${unit} exceeds available stock.`,
            'error'
          );
          break;
        }
      }
      if (hasShortage) return;
    } catch {
      // Proceed if network is unavailable
    }

    setReviewModalOpen(true);
  };

  // Execute Sale Submission with strict double-click & race guard
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = React.useRef(false);

  const handleConfirmAndCompleteSale = async () => {
    if (isSubmitting || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      const itemsToSubmit = lineItems
        .filter((i) => !isEmptyLineItem(i))
        .map((i) => {
          const isCustom = i.itemType === 'custom' || !i.productId;
          const matchedProd = i.productId ? products.find((p) => p.id === i.productId) : undefined;
          const bPrice = isCustom ? 0 : Number((i as any).buyPrice ?? matchedProd?.buyPrice ?? 0);
          const activeUnit = i.unit || matchedProd?.unit || 'Piece';
          const baseInvUnit = i.inventoryUnit || matchedProd?.unit || activeUnit;
          const deductQty = isCustom
            ? 0
            : calculateStockDeductionQuantity(i.quantity, activeUnit, baseInvUnit);
          const lineGross = (i.quantity || 0) * (i.sellingPrice || 0);
          const lineDisc = Math.max(0, Number(i.discountAmount) || 0);
          const lineNet = Math.max(0, lineGross - lineDisc);
          const lineTaxPct = Math.max(0, Number(i.taxPercent) || 0);
          const lineTaxAmt = roundCurrency((lineNet * lineTaxPct) / 100);
          const lineTotal = roundCurrency(lineNet + lineTaxAmt);

          return {
            productId: isCustom ? undefined : i.productId,
            itemType: (isCustom ? 'custom' : 'product') as 'product' | 'custom',
            productName: i.productName,
            partNumber: i.partNumber || matchedProd?.partNumber || '',
            unit: activeUnit,
            quantity: i.quantity,
            stockQuantityDeducted: deductQty,
            rate: i.sellingPrice,
            discountAmount: lineDisc,
            taxPercent: lineTaxPct,
            taxAmount: lineTaxAmt,
            amount: lineTotal,
            buyPriceSnapshot: bPrice,
          };
        });

      const res = await counterSaleService.createCounterSale({
        invoiceNumber,
        estimateRef: estimateRef || undefined,
        branchId: currentBranch?.id || undefined,
        customerName: custName,
        customerPhone: custPhone ? normalizeIndianPhoneNumber(custPhone) : undefined,
        customerId: selectedCustomerId || undefined,
        saleDate,
        subtotal,
        discountType,
        discountValue: rawDiscountVal,
        discountAmount,
        taxAmount,
        finalTotal,
        status: 'COMPLETED',
        paymentMethod,
        amountReceived,
        balanceAmount,
        paymentReference: paymentRef || undefined,
        paymentNotes: paymentNotes || undefined,
        notes,
        items: itemsToSubmit,
      });

      if (!res.success) throw new Error(res.error || 'Failed to record sale');

      // Defensive handling: ensure items is an array
      const safeData = res.data ? {
        ...res.data,
        items: Array.isArray(res.data.items) ? res.data.items : [],
      } : null;

      setCreatedSale(safeData);
      setReviewModalOpen(false);
      setIsCreatingSale(false);
      setSuccessModalOpen(true);
      showToast(`Counter Sale completed! Inventory stock updated.`, 'success');

      // Audit price overrides safely in background
      const overriddenRows = validLineItems.filter((item) => {
        if (!item.productId || item.itemType === 'custom' || item.defaultSellingPrice === undefined) return false;
        const baseUnit = item.inventoryUnit || item.unit || 'Piece';
        const expected = calculateConvertedUnitPrice(item.defaultSellingPrice, baseUnit, item.unit || baseUnit);
        return Math.abs((item.sellingPrice || 0) - expected) > 1.0;
      });
      if (overriddenRows.length > 0) {
        auditLogService
          .logSecurityEvent('PRICE_OVERRIDE', 'SUCCESS', {
            invoiceNumber,
            overriddenItems: overriddenRows.map((i) => ({
              productId: i.productId,
              productName: i.productName,
              catalogPrice: i.defaultSellingPrice,
              appliedPrice: i.sellingPrice,
              unit: i.unit,
            })),
          })
          .catch(() => {});
      }

      refreshData();
    } catch (err: any) {
      showToast(err.message || 'Failed to complete counter sale', 'error');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  // Save Draft
  const handleSaveDraft = () => {
    if (lineItems.length === 0) {
      showToast('Add at least one item before saving draft', 'error');
      return;
    }
    showToast('Counter Sale saved as Draft (Inventory stock unaffected).', 'info');
    setIsCreatingSale(false);
  };

  // Cancel Completed Sale
  const handleCancelSale = async (saleId: string) => {
    const sale = sales.find((s) => s.id === saleId);
    if (!sale) return;
    if (!window.confirm(`Are you sure you want to cancel Sale ${sale.saleNumber || sale.id}? Stock will be restored to inventory.`)) {
      return;
    }

    try {
      await counterSaleService.cancelCounterSale(saleId);
      showToast(`Sale cancelled and stock restored to inventory!`, 'info');
      refreshData();
    } catch (err: any) {
      showToast(err.message || 'Failed to cancel sale', 'error');
    }
  };

  // View Sale Details
  const handleViewSaleDetails = (sale: CounterSale) => {
    setActiveSale(sale);
    setDetailsModalOpen(true);
  };

  // Convert and render Counter Sale as Official Invoice
  const getCounterSaleRendererProps = (sale: CounterSale): DocumentRendererProps => {
    const settings = store.getSettings();
    const docData = normalizeCounterSaleToDocument(sale, settings);
    return documentDataToRendererProps(docData);
  };

  const handleViewInvoice = (sale: CounterSale) => {
    setSelectedSaleForInvoice(sale);
    setInvoicePreviewModalOpen(true);
  };

  const handlePrintInvoice = async (sale: CounterSale) => {
    try {
      await platformPrintService.printDocument(getCounterSaleRendererProps(sale));
    } catch (e) {
      console.error('Failed to trigger print:', e);
      showToast('Failed to trigger print dialog', 'error');
    }
  };

  const handlePrintThermalReceipt = (sale: CounterSale, paperWidthMm: 80 | 58 = 80) => {
    try {
      printCounterSaleThermalReceipt(sale, store.getSettings(), paperWidthMm);
    } catch (e) {
      console.error('Failed to trigger thermal receipt print:', e);
      showToast('Failed to open thermal receipt print dialog', 'error');
    }
  };

  const handleDownloadInvoice = async (sale: CounterSale) => {
    if (isGeneratingPdf) return;
    setIsGeneratingPdf(true);
    try {
      const props = getCounterSaleRendererProps(sale);
      await saveDocumentPdf(props);
      showToast(`Invoice ${sale.invoiceNumber || sale.saleNumber} downloaded!`, 'success');
    } catch (err: any) {
      console.error('Failed to download invoice PDF:', err);
      showToast('Failed to generate PDF document', 'error');
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  // View Stock Movements
  const handleViewSaleStockMovements = async (sale: CounterSale) => {
    const movsRes = await inventoryService.getStockMovements();
    const movs = (movsRes.data || []).filter((m: any) => m.reference_id === sale.invoiceNumber || m.referenceId === sale.invoiceNumber);
    setActiveStockMovements(movs);
    setStockMovementModalOpen(true);
  };

  // Search & Filter Sales History
  const filteredSales = (sales || []).filter((s) => {
    if (!s) return false;
    const rawDate = s.saleDate || (s as any).sale_date || s.createdAt || (s as any).created_at || '';
    const saleDateStr = normalizeToYyyyMmDd(rawDate);
    const todayStr = getIstTodayString();
    if (dateFilter === 'TODAY' && saleDateStr !== todayStr) return false;

    if (dateFilter === 'WEEK') {
      const now = new Date();
      const weekAgo = normalizeToYyyyMmDd(new Date(now.getTime() - 7 * 86400000));
      if (saleDateStr < weekAgo) return false;
    }

    if (dateFilter === 'MONTH') {
      const currentMonth = todayStr.substring(0, 7);
      if (!saleDateStr.startsWith(currentMonth)) return false;
    }

    if (historySearch.trim()) {
      const q = historySearch.toLowerCase().trim();
      const custNameStr = s.customerName || (s as any).customer_name || '';
      const phoneStr = s.phoneNumber || (s as any).phone_number || '';
      const invNumStr = s.invoiceNumber || (s as any).invoice_number || '';
      const saleNumStr = s.saleNumber || (s as any).sale_number || '';
      const refStr = s.estimateReference || (s as any).estimate_reference || '';
      const itemsList = s.items || (s as any).counter_sale_items || [];

      const matchCust = custNameStr.toLowerCase().includes(q);
      const matchPhone = phoneStr.toLowerCase().includes(q);
      const matchInv = invNumStr.toLowerCase().includes(q);
      const matchSaleNo = saleNumStr.toLowerCase().includes(q);
      const matchRef = refStr.toLowerCase().includes(q);
      const matchItem = Array.isArray(itemsList) && itemsList.some(
        (i: any) =>
          ((i.productNameSnapshot || i.product_name_snapshot || i.productName || '').toLowerCase().includes(q)) ||
          ((i.partNumberSnapshot || i.part_number_snapshot || i.partNumber || '').toLowerCase().includes(q))
      );
      if (!matchCust && !matchPhone && !matchInv && !matchSaleNo && !matchRef && !matchItem) return false;
    }

    return true;
  });

  // Calculate current active step for visual progress indicator
  const calculateCurrentStep = () => {
    if (lineItems.length > 0) return 4;
    if (invoiceNumber) return 3;
    if (custName) return 2;
    return 1;
  };
  const activeStep = calculateCurrentStep();

  return (
    <>
      {/* ========================================================================= */}
      {/* MODE 1: FULL-SCREEN COUNTER SALE WORKSPACE (RESPONSIVE FIX) */}
      {/* ========================================================================= */}
      {isCreatingSale ? (
        <DedicatedWorkspace
          title="COUNTER SALE"
          subtitle={currentBranch ? `Fast POS counter checkout for ${currentBranch.branchName} (${currentBranch.branchCode})` : "Create a new counter sale and update inventory automatically."}
          badgeText={currentBranch ? currentBranch.branchCode : "NEW COUNTER SALE"}
          icon={ShoppingBag}
          onClose={handleCancelWorkspace}
          onNavigateTab={onNavigateTab}
          activeTab={activeTab || 'counter-sale'}
          headerActions={
            <button
              onClick={handleSaveDraft}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Save className="w-4 h-4 text-amber-400" />
              <span className="hidden sm:inline">Save Draft</span>
            </button>
          }
        >
          {/* FORM PROGRESS INDICATOR BAR */}
          <div className="bg-slate-950 px-4 sm:px-8 py-2.5 border-b border-slate-800 text-xs font-bold flex items-center justify-between overflow-x-auto gap-4 w-full max-w-full min-w-0 box-border">
            <div className="flex items-center gap-2 text-slate-300 min-w-max">
              <span className={`w-5 h-5 rounded-full text-[10px] flex items-center justify-center font-black ${activeStep >= 1 ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-500'}`}>1</span>
              <span className={activeStep >= 1 ? 'text-white font-bold' : 'text-slate-500'}>1. Customer Information</span>
            </div>
            <ArrowRight className="w-3.5 h-3.5 text-slate-600 shrink-0" />
            <div className="flex items-center gap-2 text-slate-300 min-w-max">
              <span className={`w-5 h-5 rounded-full text-[10px] flex items-center justify-center font-black ${activeStep >= 2 ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-500'}`}>2</span>
              <span className={activeStep >= 2 ? 'text-white font-bold' : 'text-slate-500'}>2. Sale Information</span>
            </div>
            <ArrowRight className="w-3.5 h-3.5 text-slate-600 shrink-0" />
            <div className="flex items-center gap-2 text-slate-300 min-w-max">
              <span className={`w-5 h-5 rounded-full text-[10px] flex items-center justify-center font-black ${activeStep >= 3 ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-500'}`}>3</span>
              <span className={activeStep >= 3 ? 'text-white font-bold' : 'text-slate-500'}>3. Products & Stock</span>
            </div>
            <ArrowRight className="w-3.5 h-3.5 text-slate-600 shrink-0" />
            <div className="flex items-center gap-2 text-slate-300 min-w-max">
              <span className={`w-5 h-5 rounded-full text-[10px] flex items-center justify-center font-black ${activeStep >= 4 ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-500'}`}>4</span>
              <span className={activeStep >= 4 ? 'text-white font-bold' : 'text-slate-500'}>4. Discount & Summary</span>
            </div>
          </div>

          {/* MAIN FULL-WIDTH WORKSPACE CONTAINER */}
          <div className="flex-1 p-4 sm:p-6 lg:p-8 w-full max-w-full mx-auto space-y-6 pb-24 lg:pb-8 min-w-0 box-border">
            {/* SECTION 1: CUSTOMER INFORMATION */}
            <div className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-card space-y-4 w-full min-w-0 transition-colors">
              <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="w-7 h-7 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center font-black text-xs shrink-0">
                  1
                </div>
                <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">1. Customer Information</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs w-full min-w-0">
                {/* Customer Name */}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Customer Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={custName}
                    onChange={(e) => setCustName(e.target.value)}
                    placeholder="Walk-in Customer"
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                  <span className="text-[10px] text-slate-400 dark:text-slate-500 mt-1 block">Default: Walk-in Customer</span>
                </div>

                <PhoneInput
                  id="counter-sale-phone"
                  label="Phone Number (Optional)"
                  value={custPhone}
                  onChange={(val) => {
                    setCustPhone(val);
                    if (custPhoneError) setCustPhoneError('');
                  }}
                  error={custPhoneError}
                  placeholder="9876543210"
                />
              </div>
            </div>

            {/* SECTION 2: SALE INFORMATION */}
            <div className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-card space-y-4 w-full min-w-0 transition-colors">
              <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="w-7 h-7 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center font-black text-xs shrink-0">
                  2
                </div>
                <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">2. Sale Information</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs w-full min-w-0">
                {/* Sale Date */}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Sale Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={saleDate}
                    onChange={(e) => setSaleDate(e.target.value)}
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none"
                  />
                </div>

                {/* Invoice Number */}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Invoice Number *
                  </label>
                  <input
                    type="text"
                    required
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="INV-2026-00105"
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono font-bold text-blue-600 dark:text-blue-400 focus:outline-none"
                  />
                </div>

                {/* Estimate / Reference */}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Estimate / Reference (Optional)
                  </label>
                  <input
                    type="text"
                    value={estimateRef}
                    onChange={(e) => setEstimateRef(e.target.value)}
                    placeholder="e.g. EST-0012 or Quotation #Q-2026-001"
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100"
                  />
                </div>

                {/* Notes */}
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Transaction Notes (Optional)
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Internal remarks..."
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>
            </div>

            {/* SECTION 3: PRODUCTS & ITEMS */}
            <div ref={section3Ref} className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-card space-y-4 w-full min-w-0 transition-colors">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center font-black text-xs shrink-0">
                    3
                  </div>
                  <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">3. Products & Line Items</h2>
                </div>

                {isAndroidPOS ? (
                  <div className="grid grid-cols-2 gap-2.5 w-full sm:w-auto">
                    <button
                      type="button"
                      onClick={() => setScannerOpen(true)}
                      className="col-span-2 min-h-[48px] px-4 py-3 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-sm flex items-center justify-center gap-2 shadow-md shadow-blue-600/25 active:scale-[0.99] cursor-pointer"
                    >
                      <Camera className="w-4 h-4" />
                      <span>Scan Barcode (Rear Camera)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setBrowseProductsOpen(true)}
                      className="min-h-[44px] px-3 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Search className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>Browse Catalog</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setCustomItemTrigger((c) => c + 1)}
                      className="min-h-[44px] px-3 py-2.5 rounded-2xl bg-amber-50 dark:bg-amber-950/60 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                      <span>Quick Add Custom</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPairToDesktopOpen(true)}
                      className="col-span-2 min-h-[44px] px-3 py-2.5 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-900/60 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <QrCode className="w-3.5 h-3.5" />
                      <span>Pair Phone to Desktop POS</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setBrowseProductsOpen(true)}
                      title="Browse inventory products (F3)"
                      className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Search className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>Browse Products (F3)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setCustomItemTrigger((c) => c + 1)}
                      className="px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/60 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                      <span>Quick Add Custom</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenPhoneScannerModal}
                      className={`px-3 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 border transition-colors cursor-pointer ${
                        phoneSessionStatus === 'connected'
                          ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                          : 'bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 border-indigo-200 dark:border-indigo-900/60 text-indigo-700 dark:text-indigo-300'
                      }`}
                    >
                      {phoneSessionStatus === 'connected' ? (
                        <Wifi className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Smartphone className="w-3.5 h-3.5" />
                      )}
                      <span>{phoneSessionStatus === 'connected' ? 'Phone Connected' : 'Connect Phone Scanner'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setScannerOpen(true)}
                      className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm shadow-blue-600/20 transition-colors cursor-pointer"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>Scan Barcode</span>
                    </button>
                  </div>
                )}
              </div>

              {/* USB / Bluetooth Hardware Barcode Scanner & Keyboard Input */}
              <form
                onSubmit={handleHardwareBarcodeSubmit}
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-3 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
              >
                <div className="relative flex-1 min-w-0">
                  <Barcode className="w-4 h-4 text-blue-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    ref={hardwareBarcodeInputRef}
                    type="text"
                    value={hardwareBarcodeInput}
                    onChange={(e) => setHardwareBarcodeInput(e.target.value)}
                    placeholder="USB / Bluetooth scanner or enter barcode + Enter to add to cart..."
                    className="w-full pl-9 pr-3 py-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                    aria-label="Barcode scanner input"
                  />
                </div>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
                >
                  <Barcode className="w-3.5 h-3.5" />
                  <span>Add by Barcode</span>
                </button>
              </form>

              {/* Unknown Barcode Notification Banner */}
              {unknownBarcodePrompt && (
                <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="font-extrabold text-amber-900 dark:text-amber-200">
                        Unknown Barcode: <span className="font-mono">{unknownBarcodePrompt}</span>
                      </p>
                      <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                        This barcode is not assigned to any product in your current workspace.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setQuickRegisterBarcode(unknownBarcodePrompt)}
                      className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Register Product Manually</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setUnknownBarcodePrompt(null)}
                      className="p-1.5 rounded-xl text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer"
                      aria-label="Dismiss unknown barcode banner"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              <div ref={lineItemsWrapperRef}>
                <ProductLineItemsTable
                  mode="counterSale"
                  items={lineItems}
                  onChange={(newItems) => {
                    lineItemsRef.current = newItems;
                    setLineItems(newItems);
                  }}
                  currency="₹"
                  fallbackProducts={products}
                  usesPartNumber={usesPartNumber}
                  branchId={currentBranch?.id}
                  openCustomTrigger={customItemTrigger}
                  canEditPrice={canOverridePrice}
                />
                {!canOverridePrice && (
                  <p className="mt-2 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    Catalog selling prices are locked for your role. Contact a Manager, Admin, or Owner to override product rates.
                  </p>
                )}
              </div>
            </div>

            {/* SECTION 4: DISCOUNT & SUMMARY */}
            <div className="bg-white dark:bg-slate-900 p-5 sm:p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-card space-y-6 w-full min-w-0 transition-colors">
              <div className="flex items-center gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="w-7 h-7 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center font-black text-xs shrink-0">
                  4
                </div>
                <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">4. Discount & Summary</h2>
              </div>

              {/* DISCOUNT INPUTS */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs w-full min-w-0">
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Discount Type
                  </span>
                  <div className="flex bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-800 w-full min-w-0">
                    <button
                      type="button"
                      onClick={() => setDiscountType('fixed')}
                      className={`flex-1 py-2 rounded-lg font-bold transition-all text-xs cursor-pointer ${
                        discountType === 'fixed'
                          ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      ₹ Fixed Amount
                    </button>
                    <button
                      type="button"
                      onClick={() => setDiscountType('percentage')}
                      className={`flex-1 py-2 rounded-lg font-bold transition-all text-xs cursor-pointer ${
                        discountType === 'percentage'
                          ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      % Percentage
                    </button>
                  </div>
                </div>

                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                    Discount Value
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.01"
                    value={discountValue}
                    onChange={(e) => setDiscountValue(e.target.value)}
                    placeholder={discountType === 'fixed' ? 'e.g. 500' : 'e.g. 10'}
                    className="w-full min-w-0 box-border px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              {/* PAYMENT & SETTLEMENT SECTION */}
              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3">
                <span className="text-xs font-extrabold text-slate-800 dark:text-slate-200 uppercase tracking-wider block">
                  Payment & Settlement
                </span>

                {isAndroidPOS && (
                  <div className="grid grid-cols-4 gap-2">
                    {(['Cash', 'UPI', 'Card', 'Credit / Udhari'] as const).map((methodOption) => (
                      <button
                        key={methodOption}
                        type="button"
                        onClick={() => {
                          setPaymentMethod(methodOption);
                          if (methodOption === 'Credit / Udhari') {
                            setAmountReceivedStr('0');
                          } else {
                            setAmountReceivedStr(String(finalTotal));
                          }
                        }}
                        className={`min-h-[42px] px-2 py-2 rounded-xl text-[11px] font-extrabold border transition-colors cursor-pointer ${
                          paymentMethod === methodOption
                            ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                            : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {methodOption === 'Credit / Udhari' ? 'Udhari' : methodOption}
                      </button>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 text-xs">
                  <div className="min-w-0">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                      Payment Method *
                    </label>
                    <select
                      value={paymentMethod}
                      onChange={(e) => {
                        const val = e.target.value as any;
                        setPaymentMethod(val);
                        if (val === 'Credit / Udhari') {
                          setAmountReceivedStr('0');
                        } else if (amountReceivedStr === '0' || amountReceivedStr === '') {
                          setAmountReceivedStr(String(finalTotal));
                        }
                      }}
                      className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                    >
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                      <option value="Card">Card</option>
                      <option value="Cheque">Cheque</option>
                      <option value="Credit / Udhari">Credit / Udhari</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                      Amount Received (₹)
                    </label>
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      max={finalTotal}
                      step="0.01"
                      disabled={paymentMethod === 'Credit / Udhari'}
                      value={paymentMethod === 'Credit / Udhari' ? '0' : (amountReceivedStr === '' ? finalTotal : amountReceivedStr)}
                      onChange={(e) => setAmountReceivedStr(e.target.value)}
                      placeholder={String(finalTotal)}
                      className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-extrabold text-emerald-600 dark:text-emerald-400 focus:outline-none focus:border-blue-500 disabled:opacity-60"
                    />
                    <span className="text-[10px] text-slate-400 block mt-0.5 font-semibold">
                      {balanceAmount > 0 ? `Balance Due: ${formatCurrency(balanceAmount)}` : 'Fully Paid'}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                      Reference / Txn ID
                    </label>
                    <input
                      type="text"
                      value={paymentRef}
                      onChange={(e) => setPaymentRef(e.target.value)}
                      placeholder="e.g. UPI Ref / Cheque No."
                      className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
                    />
                  </div>

                  <div className="min-w-0">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase mb-1">
                      Payment Notes
                    </label>
                    <input
                      type="text"
                      value={paymentNotes}
                      onChange={(e) => setPaymentNotes(e.target.value)}
                      placeholder="e.g. GPay / Bank Remarks"
                      className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
                    />
                  </div>
                </div>
              </div>

              {/* BOTTOM TOTALS BREAKDOWN AND COMPLETE SALE ACTION */}
              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col md:flex-row justify-between items-start md:items-end gap-6 w-full min-w-0">
                {/* Validation errors inline notice if any */}
                <div className="flex-1 w-full min-w-0 space-y-3">
                  {validationErrors.length > 0 ? (
                    <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-900/60 text-rose-700 dark:text-rose-300 text-xs font-semibold space-y-1.5 w-full">
                      <span className="font-bold flex items-center gap-1.5 text-rose-900 dark:text-rose-100 text-sm">
                        <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                        Please fix before completing:
                      </span>
                      <p className="text-xs text-rose-700 dark:text-rose-300 pl-5.5">{validationErrors[0]}</p>
                    </div>
                  ) : (
                    <div className="p-4 rounded-2xl bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/60 text-emerald-800 dark:text-emerald-300 text-xs space-y-1">
                      <span className="font-bold flex items-center gap-1.5 text-emerald-900 dark:text-emerald-100">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        Ready to Complete
                      </span>
                      <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
                        Stock balances will be automatically updated in inventory upon sale completion.
                      </p>
                    </div>
                  )}
                </div>

                {/* Right-aligned Totals Summary Card & Action Button */}
                <div className="w-full md:w-80 space-y-4 shrink-0">
                  <div className="bg-slate-50 dark:bg-slate-800/40 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Total Line Items:</span>
                      <span className="font-bold text-slate-900 dark:text-slate-100">{validLineItems.length} Items</span>
                    </div>
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Subtotal:</span>
                      <span className="font-bold text-slate-900 dark:text-slate-100">{formatCurrency(subtotal)}</span>
                    </div>
                    <div className="flex justify-between text-amber-600 dark:text-amber-400">
                      <span>Discount:</span>
                      <span className="font-bold">-{formatCurrency(discountAmount)}</span>
                    </div>
                    {taxAmount > 0 && (
                      <div className="flex justify-between text-slate-600 dark:text-slate-400">
                        <span>Tax / GST:</span>
                        <span className="font-bold text-slate-900 dark:text-slate-100">+{formatCurrency(taxAmount)}</span>
                      </div>
                    )}
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex justify-between items-center">
                      <span className="font-extrabold text-slate-900 dark:text-slate-100 text-sm">FINAL TOTAL:</span>
                      <span className="text-2xl font-black text-emerald-600 dark:text-emerald-400">{formatCurrency(finalTotal)}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={validationErrors.length > 0}
                    onClick={handleOpenReviewModal}
                    className="w-full py-4 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-sm shadow-xl shadow-emerald-600/30 disabled:opacity-50 transition-all transform hover:-translate-y-0.5 cursor-pointer text-center flex items-center justify-center gap-2"
                  >
                    <span>REVIEW & COMPLETE SALE</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* MOBILE STICKY BOTTOM ACTION BAR */}
          <div className="lg:hidden fixed bottom-0 left-0 right-0 bg-slate-900 text-white p-4 border-t border-slate-800 z-40 flex items-center justify-between shadow-2xl">
            <div>
              <span className="text-[10px] text-slate-400 uppercase font-bold block">Final Total</span>
              <span className="text-xl font-black text-emerald-400">{formatCurrency(finalTotal)}</span>
            </div>
            <button
              type="button"
              disabled={validationErrors.length > 0}
              onClick={handleOpenReviewModal}
              className="px-6 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs shadow-md disabled:opacity-50"
            >
              Review & Complete Sale
            </button>
          </div>
        </DedicatedWorkspace>
      ) : (
        /* ========================================================================= */
        /* MODE 2: MAIN COUNTER SALE LANDING PAGE & SALES HISTORY */
        /* ========================================================================= */
        <div className="space-y-6 animate-fade-in pb-16">
          {/* HERO HEADER */}
          <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-blue-950 p-6 rounded-3xl text-white shadow-2xl flex flex-col sm:flex-row justify-between items-start sm:items-center gap-6">
            <div>
              <div className="flex items-center gap-2 text-amber-400 font-bold text-xs uppercase tracking-widest">
                <ShoppingBag className="w-4 h-4" />
                <span>Direct Counter Point of Sale</span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-black tracking-tight mt-1">
                Counter Sale
              </h1>
              <p className="text-xs sm:text-sm text-slate-300 mt-1 max-w-xl">
                Record sales made directly at the counter and automatically update inventory stock balances.
              </p>
            </div>

            <div className="flex flex-col sm:items-end gap-2.5 w-full sm:w-auto">
              <button
                type="button"
                onClick={handleOpenWorkspace}
                className="w-full sm:w-auto flex items-center justify-center gap-2 px-6 py-3.5 rounded-2xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-sm shadow-lg shadow-amber-500/25 transition-all transform hover:-translate-y-0.5 active:translate-y-0 cursor-pointer"
              >
                <Plus className="w-5 h-5 stroke-[3]" />
                <span>+ New Counter Sale</span>
              </button>

              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:justify-end">
                <button
                  type="button"
                  onClick={() => handleOpenWorkspaceWithAction('scan')}
                  className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm cursor-pointer"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>Scan Barcode</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenWorkspaceWithAction('browse')}
                  className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/15 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>Browse Products</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenWorkspaceWithAction('custom')}
                  className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-amber-300 border border-white/15 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Quick Add</span>
                </button>
                {isAndroidPOS ? (
                  <button
                    type="button"
                    onClick={() => setPairToDesktopOpen(true)}
                    className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-2 rounded-xl bg-indigo-500/30 hover:bg-indigo-500/40 text-indigo-100 border border-indigo-400/30 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <QrCode className="w-3.5 h-3.5" />
                    <span>Pair to Desktop POS</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleOpenWorkspaceWithAction('connect_phone')}
                    className="flex-1 sm:flex-none min-h-[40px] px-3.5 py-2 rounded-xl bg-indigo-500/30 hover:bg-indigo-500/40 text-indigo-100 border border-indigo-400/30 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Smartphone className="w-3.5 h-3.5" />
                    <span>Connect Phone Scanner</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* SALES SUMMARY METRICS CARDS */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-card flex flex-col justify-between transition-colors">
              <div className="flex items-center justify-between">
                <span className="text-[10px] sm:text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  Today's Sales
                </span>
                <div className="w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold">
                  <DollarSign className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-3">
                <h3 className="text-xl sm:text-2xl font-black text-emerald-600 dark:text-emerald-400">
                  {formatCurrency(metrics.todayTotal)}
                </h3>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-semibold mt-0.5 block">
                  {metrics.todayCount} transactions today
                </span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-card flex flex-col justify-between transition-colors">
              <div className="flex items-center justify-between">
                <span className="text-[10px] sm:text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  This Month's Sales
                </span>
                <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
                  <Calendar className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-3">
                <h3 className="text-xl sm:text-2xl font-black text-blue-600 dark:text-blue-400">
                  {formatCurrency(metrics.monthTotal)}
                </h3>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-semibold mt-0.5 block">
                  Current billing month
                </span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-card flex flex-col justify-between transition-colors">
              <div className="flex items-center justify-between">
                <span className="text-[10px] sm:text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  Net Sales Value
                </span>
                <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 flex items-center justify-center font-bold">
                  <Layers className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-3">
                <h3 className="text-xl sm:text-2xl font-black text-indigo-600 dark:text-indigo-400">
                  {formatCurrency(metrics.netSales)}
                </h3>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-semibold mt-0.5 block">
                  {metrics.totalTransactions} completed sales
                </span>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-card flex flex-col justify-between transition-colors">
              <div className="flex items-center justify-between">
                <span className="text-[10px] sm:text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                  Discounts Given
                </span>
                <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 flex items-center justify-center font-bold">
                  <Tag className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-3">
                <h3 className="text-xl sm:text-2xl font-black text-amber-600 dark:text-amber-400">
                  {formatCurrency(metrics.totalDiscounts)}
                </h3>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-semibold mt-0.5 block">
                  Total sales discount value
                </span>
              </div>
            </div>
          </div>

          {/* ALL SALES HISTORY TABLE & SEARCH */}
          <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-card overflow-hidden space-y-4 p-5 transition-colors">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b border-slate-100 dark:border-slate-800 pb-4">
              <div>
                <h2 className="text-lg font-black text-slate-900 dark:text-slate-100">All Sales History</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">Historical records of completed counter sales</p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
                <div className="relative min-w-[240px] flex-1 sm:flex-none">
                  <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400 dark:text-slate-500" />
                  <input
                    type="text"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="Search Customer, Phone, Invoice #..."
                    className="w-full pl-9 pr-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-semibold text-slate-900 dark:text-slate-100 focus:outline-none"
                  />
                </div>

                <div className="flex items-center bg-slate-100 dark:bg-slate-800 p-1 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-800">
                  <button
                    onClick={() => setDateFilter('ALL')}
                    className={`px-3 py-1.5 rounded-lg transition-colors ${dateFilter === 'ALL' ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs' : 'text-slate-600 dark:text-slate-400'}`}
                  >
                    All
                  </button>
                  <button
                    onClick={() => setDateFilter('TODAY')}
                    className={`px-3 py-1.5 rounded-lg transition-colors ${dateFilter === 'TODAY' ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs' : 'text-slate-600 dark:text-slate-400'}`}
                  >
                    Today
                  </button>
                  <button
                    onClick={() => setDateFilter('WEEK')}
                    className={`px-3 py-1.5 rounded-lg transition-colors ${dateFilter === 'WEEK' ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs' : 'text-slate-600 dark:text-slate-400'}`}
                  >
                    This Week
                  </button>
                  <button
                    onClick={() => setDateFilter('MONTH')}
                    className={`px-3 py-1.5 rounded-lg transition-colors ${dateFilter === 'MONTH' ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs' : 'text-slate-600 dark:text-slate-400'}`}
                  >
                    This Month
                  </button>
                </div>
              </div>
            </div>

            {/* Mobile View Switcher (Table swipe vs Cards) */}
            <div className="flex md:hidden items-center justify-between px-1 py-1.5 bg-slate-100 dark:bg-slate-800/80 rounded-xl text-xs">
              <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 pl-2">Display Mode:</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setMobileViewMode('table')}
                  className={`px-3 py-1 rounded-lg font-bold transition-all ${
                    mobileViewMode === 'table'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                  }`}
                >
                  Table (Swipeable)
                </button>
                <button
                  type="button"
                  onClick={() => setMobileViewMode('cards')}
                  className={`px-3 py-1 rounded-lg font-bold transition-all ${
                    mobileViewMode === 'cards'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900'
                  }`}
                >
                  Cards
                </button>
              </div>
            </div>

            {/* Table View (Desktop, Tablet & Mobile Swipe) */}
            <div className={mobileViewMode === 'cards' ? 'hidden md:block' : 'block'}>
              <ScrollableTable minWidth="1100px" scrollbarPosition="below-header">
                <table className="w-full min-w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                      <th className="p-3.5 min-w-[120px] whitespace-nowrap">Sale #</th>
                      <th className="p-3.5 min-w-[120px] whitespace-nowrap">Invoice #</th>
                      <th className="p-3.5 min-w-[160px]">Customer Name</th>
                      <th className="p-3.5 min-w-[120px] whitespace-nowrap">Phone</th>
                      <th className="p-3.5 min-w-[110px] whitespace-nowrap">Date</th>
                      <th className="p-3.5 min-w-[80px] text-center whitespace-nowrap">Items</th>
                      <th className="p-3.5 min-w-[110px] text-right whitespace-nowrap">Subtotal</th>
                      <th className="p-3.5 min-w-[100px] text-right whitespace-nowrap">Discount</th>
                      <th className="p-3.5 min-w-[120px] text-right whitespace-nowrap">Final Total</th>
                      <th className="p-3.5 min-w-[110px] whitespace-nowrap">Status</th>
                      <th className="p-3.5 min-w-[240px] text-center whitespace-nowrap">Actions</th>
                    </tr>
                  </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredSales.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="p-8 text-center text-slate-400 dark:text-slate-500">
                        No counter sales recorded yet. Click <strong>+ New Counter Sale</strong> to open the full-screen workspace!
                      </td>
                    </tr>
                  ) : (
                    filteredSales.map((s) => (
                      <tr key={s.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                        <td className="p-3.5 min-w-[120px] font-mono font-bold text-blue-600 dark:text-blue-400 whitespace-nowrap">{s.saleNumber}</td>
                        <td className="p-3.5 min-w-[120px] font-mono font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">{s.invoiceNumber}</td>
                        <td className="p-3.5 min-w-[160px] font-bold text-slate-900 dark:text-slate-100">{s.customerName}</td>
                        <td className="p-3.5 min-w-[120px] text-slate-500 dark:text-slate-400 whitespace-nowrap">{s.phoneNumber || '-'}</td>
                        <td className="p-3.5 min-w-[110px] text-slate-600 dark:text-slate-300 whitespace-nowrap">{formatDate(s.saleDate)}</td>
                        <td className="p-3.5 min-w-[80px] text-center font-bold text-slate-700 dark:text-slate-300 whitespace-nowrap">{s.items.length}</td>
                        <td className="p-3.5 min-w-[110px] text-right font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap font-mono">{formatCurrency(s.subtotal)}</td>
                        <td className="p-3.5 min-w-[100px] text-right font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap font-mono">
                          {s.discountAmount > 0 ? `-${formatCurrency(s.discountAmount)}` : '-'}
                        </td>
                        <td className="p-3.5 min-w-[120px] text-right font-black text-emerald-600 dark:text-emerald-400 text-sm whitespace-nowrap font-mono">
                          {formatCurrency(s.finalTotal)}
                        </td>
                        <td className="p-3.5 min-w-[110px] whitespace-nowrap">
                          <span
                            className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                              s.status === 'COMPLETED' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' : 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                            }`}
                          >
                            {s.status}
                          </span>
                        </td>
                        <td className="p-3.5 min-w-[240px] text-center whitespace-nowrap">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              onClick={() => handleViewInvoice(s)}
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 font-bold text-xs transition-colors flex items-center gap-1 cursor-pointer"
                              title="View & Verify Official Invoice"
                            >
                              <FileText className="w-3.5 h-3.5" />
                              <span>Invoice</span>
                            </button>
                            <button
                              onClick={() => handleDownloadInvoice(s)}
                              disabled={isGeneratingPdf}
                              className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
                              title="Download Invoice PDF"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => handleViewSaleDetails(s)}
                              className="px-2.5 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 text-blue-700 dark:text-blue-300 font-bold text-xs transition-colors flex items-center gap-1 cursor-pointer"
                              title="View Sale Details & Stock Audit"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Details</span>
                            </button>
                            {s.status === 'COMPLETED' && (
                              <button
                                onClick={() => handleCancelSale(s.id)}
                                className="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 hover:bg-rose-100 text-rose-600 dark:text-rose-300 transition-colors cursor-pointer"
                                title="Cancel Sale & Revert Stock"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              </ScrollableTable>
            </div>

            {/* Mobile Cards View */}
            <div className={mobileViewMode === 'cards' ? 'block md:hidden space-y-3' : 'hidden'}>
              {filteredSales.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">No sales found.</p>
              ) : (
                filteredSales.map((s) => (
                  <div key={s.id} className="bg-slate-50 dark:bg-slate-950 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                    <div className="flex justify-between items-start">
                      <div>
                        <span className="font-mono font-bold text-blue-600 dark:text-blue-400">{s.saleNumber}</span>
                        <h4 className="font-extrabold text-slate-900 dark:text-slate-100 text-sm mt-0.5">{s.customerName}</h4>
                        {s.phoneNumber && <p className="text-slate-500 dark:text-slate-400">{s.phoneNumber}</p>}
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${
                          s.status === 'COMPLETED' ? 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-300' : 'bg-rose-100 dark:bg-rose-950/80 text-rose-800 dark:text-rose-300'
                        }`}
                      >
                        {s.status}
                      </span>
                    </div>

                    <div className="flex justify-between items-center text-slate-600 dark:text-slate-400 pt-1 border-t border-slate-200 dark:border-slate-800">
                      <span>Invoice: <strong className="text-slate-900 dark:text-slate-100">{s.invoiceNumber}</strong></span>
                      <span>Date: {formatDate(s.saleDate)}</span>
                    </div>

                    <div className="flex justify-between items-center pt-1">
                      <span className="font-bold text-slate-700 dark:text-slate-300">{s.items.length} Item(s)</span>
                      <span className="text-base font-black text-emerald-600 dark:text-emerald-400">{formatCurrency(s.finalTotal)}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <button
                        onClick={() => handleViewInvoice(s)}
                        className="flex-1 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-bold text-center text-xs flex items-center justify-center gap-1"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        <span>Invoice</span>
                      </button>
                      <button
                        onClick={() => handleDownloadInvoice(s)}
                        disabled={isGeneratingPdf}
                        className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold"
                        title="Download PDF"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => handleViewSaleDetails(s)}
                        className="flex-1 py-2 rounded-xl bg-blue-600 text-white font-bold text-center text-xs flex items-center justify-center gap-1"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Details</span>
                      </button>
                      {s.status === 'COMPLETED' && (
                        <button
                          onClick={() => handleCancelSale(s.id)}
                          className="py-2 px-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 font-bold text-xs"
                          title="Cancel Sale"
                        >
                          <Ban className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* --- ALL SHARED MODALS --- */}


      {/* 2. PRE-SUBMISSION REVIEW MODAL */}
      <Modal
        isOpen={reviewModalOpen}
        onClose={() => setReviewModalOpen(false)}
        title="Review Counter Sale"
        maxWidth="4xl"
      >
        <div className="space-y-4 py-1 text-xs">
          <div className="bg-amber-50 dark:bg-amber-950/60 p-4 rounded-2xl border border-amber-200 dark:border-amber-900/60 text-amber-900 dark:text-amber-200 space-y-1">
            <h4 className="font-extrabold text-sm">Final Review Before Financial Confirmation</h4>
            <p className="text-xs">
              Once confirmed, this sale will be recorded and inventory stock will be reduced.
            </p>
          </div>

          <div className="space-y-2 bg-slate-50 dark:bg-slate-800/40 p-4 rounded-2xl border border-slate-200 dark:border-slate-800">
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-bold">Customer:</span>
              <span className="font-black text-slate-900 dark:text-slate-100">{custName}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-bold">Invoice Number:</span>
              <span className="font-mono font-bold text-blue-600 dark:text-blue-400">{invoiceNumber}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-bold">Sale Date:</span>
              <span className="font-bold text-slate-900 dark:text-slate-100">{formatDate(saleDate)}</span>
            </div>
            <div className="flex justify-between pt-1 border-t border-slate-200 dark:border-slate-700">
              <span className="text-slate-500 dark:text-slate-400 font-bold">Payment Method:</span>
              <span className="font-bold text-blue-600 dark:text-blue-400">{paymentMethod}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400 font-bold">Amount Received:</span>
              <span className="font-extrabold text-emerald-600 dark:text-emerald-400">{formatCurrency(amountReceived)}</span>
            </div>
            {balanceAmount > 0 && (
              <div className="flex justify-between">
                <span className="text-rose-600 dark:text-rose-400 font-bold">Balance Due:</span>
                <span className="font-black text-rose-600 dark:text-rose-400">{formatCurrency(balanceAmount)}</span>
              </div>
            )}
          </div>

          {/* Stock Impact Summary */}
          <div className="space-y-2">
            <span className="font-bold text-slate-500 dark:text-slate-400 uppercase block text-[11px]">Authoritative Stock Breakdown:</span>
            {validLineItems.map((item, idx) => {
              const isCustom = item.itemType === 'custom' || !item.productId;
              if (isCustom) {
                return (
                  <div key={`custom-${idx}`} className="flex justify-between items-center p-3 rounded-xl bg-amber-50/40 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-slate-100">{item.productName}</span>
                      <span className="text-[10px] text-amber-700 dark:text-amber-300 block font-bold">
                        Custom Non-Inventory Item
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="font-bold text-slate-900 dark:text-slate-100 block">
                        {item.quantity} {item.unit || 'Piece'} × {formatCurrency(item.sellingPrice || 0)}
                      </span>
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 block">No inventory deduction</span>
                    </div>
                  </div>
                );
              }
              const beforeSale = item.availableStock ?? 0;
              const baseUnit = item.inventoryUnit || item.unit || 'Piece';
              const activeUnit = item.unit || baseUnit;
              const deductQty = calculateStockDeductionQuantity(item.quantity, activeUnit, baseUnit);
              const afterSale = roundQuantity(beforeSale - deductQty, 4);
              return (
                <div key={`${item.productId}-${idx}`} className="flex justify-between items-center p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div>
                    <span className="font-bold text-slate-900 dark:text-slate-100">{item.productName}</span>
                    <span className="text-[10px] text-slate-400 dark:text-slate-500 block font-mono">Part #: {item.partNumber || 'N/A'}</span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 block mt-0.5">
                      Available before sale: <strong className="text-slate-700 dark:text-slate-300 font-mono">{beforeSale} {baseUnit}</strong>
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="font-black text-rose-600 dark:text-rose-400 block">
                      -{item.quantity} {activeUnit}
                      {formatDisplayUnit(activeUnit) !== formatDisplayUnit(baseUnit) ? ` (-${deductQty} ${baseUnit})` : ''}
                    </span>
                    <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold block">
                      Expected after sale: <strong className="font-mono">{afterSale}</strong> {baseUnit}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex justify-between items-center">
            <div>
              <span className="text-[10px] text-slate-400 dark:text-slate-500 uppercase font-bold block">Final Amount</span>
              <span className="text-2xl font-black text-emerald-600 dark:text-emerald-400">{formatCurrency(finalTotal)}</span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setReviewModalOpen(false)}
                className="px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-300"
              >
                Back & Edit
              </button>
              <button
                type="button"
                onClick={handleConfirmAndCompleteSale}
                disabled={isSubmitting}
                className={`px-6 py-2.5 rounded-xl text-white font-extrabold shadow-md shadow-emerald-600/20 transition-all ${
                  isSubmitting ? 'bg-emerald-800 opacity-60 cursor-not-allowed' : 'bg-emerald-600 hover:bg-emerald-500 cursor-pointer'
                }`}
              >
                {isSubmitting ? 'PROCESSING SALE...' : 'CONFIRM & COMPLETE SALE'}
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* 3. SUCCESS CONFIRMATION MODAL */}
      {createdSale && (
        <Modal
          isOpen={successModalOpen}
          onClose={() => setSuccessModalOpen(false)}
          title="✓ SALE COMPLETED"
          maxWidth="md"
        >
          <div className="text-center space-y-4 py-2">
            <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-950/80 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-10 h-10" />
            </div>

            <div>
              <h3 className="text-lg font-black text-slate-900 dark:text-slate-100">✓ SALE COMPLETED</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Counter Sale: <strong className="text-blue-600 dark:text-blue-400 font-mono">{createdSale.saleNumber || 'CS-N/A'}</strong> • Invoice: <strong className="text-slate-900 dark:text-slate-100 font-mono">{createdSale.invoiceNumber || 'INV-N/A'}</strong>
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 font-semibold">
                Customer: <strong className="text-slate-900 dark:text-slate-200">{createdSale.customerName || 'Walk-in Customer'}</strong>
              </p>
            </div>

            {/* Financial Settlement Card */}
            <div className="bg-slate-50 dark:bg-slate-800/50 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-1.5 text-xs text-left">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400 font-bold">Total Amount:</span>
                <span className="font-black text-slate-900 dark:text-slate-100">{formatCurrency(createdSale.finalTotal || 0)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400 font-bold">Payment Method:</span>
                <span className="font-bold text-blue-600 dark:text-blue-400">{createdSale.paymentMethod || 'Cash'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400 font-bold">Amount Received:</span>
                <span className="font-extrabold text-emerald-600 dark:text-emerald-400">
                  {formatCurrency(createdSale.amountReceived !== undefined ? createdSale.amountReceived : (createdSale.finalTotal || 0))}
                </span>
              </div>
              {(createdSale.balanceAmount || 0) > 0 && (
                <div className="flex justify-between pt-1 border-t border-slate-200 dark:border-slate-700">
                  <span className="text-rose-600 dark:text-rose-400 font-bold">Balance Due:</span>
                  <span className="font-black text-rose-600 dark:text-rose-400">{formatCurrency(createdSale.balanceAmount || 0)}</span>
                </div>
              )}
            </div>

            {/* Defensive Items Render */}
            <div className="bg-slate-50 dark:bg-slate-800/40 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2 text-left text-xs">
              <span className="font-extrabold text-slate-800 dark:text-slate-200 uppercase block text-[10px]">
                Inventory Stock Updated:
              </span>
              {(Array.isArray(createdSale?.items) ? createdSale.items : []).map((item, idx) => {
                const isCustom = item.itemType === 'custom' || !item.productId;
                const p = item.productId ? products.find((prod) => prod.id === item.productId) : undefined;
                const availNow = p ? (p.currentStock ?? (p as any).current_stock ?? 0) : 0;
                return (
                  <div key={item.id || `${item.productId || 'custom'}-${idx}`} className="flex justify-between items-center py-1 border-b border-slate-100 dark:border-slate-800 last:border-0">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-slate-100">{item.productNameSnapshot || 'Product'}</span>
                      <span className="text-[10px] text-slate-400 dark:text-slate-500 block font-mono">
                        {isCustom ? 'Custom Item' : `Part #: ${item.partNumberSnapshot || 'N/A'}`}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="font-bold text-rose-600 dark:text-rose-400">
                        Sold: {item.quantity} {item.unit || ''}
                      </span>
                      <span className="font-black text-emerald-600 dark:text-emerald-400 block text-xs">
                        {isCustom ? 'Custom (No stock change)' : `${availNow} units remaining`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap justify-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setSuccessModalOpen(false);
                  handleOpenWorkspace();
                }}
                className="px-4 py-2.5 rounded-xl bg-amber-500 text-slate-950 font-bold text-xs hover:bg-amber-400"
              >
                + New Counter Sale
              </button>
              <button
                type="button"
                onClick={() => {
                  setSuccessModalOpen(false);
                  handleViewInvoice(createdSale);
                }}
                className="px-4 py-2.5 rounded-xl bg-emerald-600 text-white font-bold text-xs hover:bg-emerald-500 flex items-center gap-1.5 cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>{isAndroidPOS ? 'Preview / Share PDF' : 'View / Print Invoice'}</span>
              </button>
              {!isAndroidPOS && (
                <button
                  type="button"
                  onClick={() => handlePrintThermalReceipt(createdSale, 80)}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 text-white font-bold text-xs hover:bg-slate-700 flex items-center gap-1.5 cursor-pointer"
                >
                  <Receipt className="w-3.5 h-3.5" />
                  <span>Print 80mm Receipt</span>
                </button>
              )}
              {isAndroidPOS && (
                <button
                  type="button"
                  onClick={() => void handleDownloadInvoice(createdSale)}
                  disabled={isGeneratingPdf}
                  className="px-4 py-2.5 rounded-xl bg-indigo-600 text-white font-bold text-xs hover:bg-indigo-500 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  <span>{isGeneratingPdf ? 'Preparing...' : 'Share / Print PDF'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setSuccessModalOpen(false);
                  handleViewSaleDetails(createdSale);
                }}
                className="px-4 py-2.5 rounded-xl bg-blue-600 text-white font-bold text-xs hover:bg-blue-500 flex items-center gap-1.5"
              >
                <Eye className="w-3.5 h-3.5" />
                <span>View Sale Details</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* 3b. INVOICE PROOF PREVIEW & DOWNLOAD MODAL */}
      {selectedSaleForInvoice && (
        <Modal
          isOpen={invoicePreviewModalOpen}
          onClose={() => setInvoicePreviewModalOpen(false)}
          title={`Official Invoice Proof — ${selectedSaleForInvoice.invoiceNumber || selectedSaleForInvoice.saleNumber}`}
          maxWidth="4xl"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap justify-between items-center gap-3 p-3 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200 dark:border-slate-800">
              <div>
                <span className="text-[11px] text-blue-600 dark:text-blue-400 font-mono font-bold block">
                  Sale #: {selectedSaleForInvoice.saleNumber} • Invoice #: {selectedSaleForInvoice.invoiceNumber}
                </span>
                <p className="text-xs text-slate-800 dark:text-slate-200 font-bold mt-0.5">
                  Customer: {selectedSaleForInvoice.customerName} {selectedSaleForInvoice.phoneNumber ? `(${selectedSaleForInvoice.phoneNumber})` : ''}
                </p>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">
                  Date: {formatDate(selectedSaleForInvoice.saleDate)} • Method: {selectedSaleForInvoice.paymentMethod || 'Cash'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!isAndroidPOS && (
                  <>
                    <button
                      type="button"
                      onClick={() => handlePrintThermalReceipt(selectedSaleForInvoice, 80)}
                      className="px-3 py-2 rounded-xl bg-slate-900 dark:bg-slate-700 text-white text-xs font-bold hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <Receipt className="w-3.5 h-3.5" />
                      <span>Thermal 80mm</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handlePrintThermalReceipt(selectedSaleForInvoice, 58)}
                      className="px-3 py-2 rounded-xl bg-slate-700 text-white text-xs font-bold hover:bg-slate-600 flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <Receipt className="w-3.5 h-3.5" />
                      <span>58mm</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void handlePrintInvoice(selectedSaleForInvoice)}
                  className="px-3.5 py-2 rounded-xl bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold hover:bg-slate-300 dark:hover:bg-slate-600 flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{isAndroidPOS ? 'Android Print Service' : 'Print A4'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadInvoice(selectedSaleForInvoice)}
                  disabled={isGeneratingPdf}
                  className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold hover:bg-blue-500 flex items-center gap-1.5 cursor-pointer shadow-md shadow-blue-500/20 disabled:opacity-50 transition-colors"
                >
                  {isAndroidPOS ? <Share2 className="w-3.5 h-3.5" /> : <Download className="w-3.5 h-3.5" />}
                  <span>
                    {isGeneratingPdf
                      ? 'Generating...'
                      : isAndroidPOS
                      ? 'Save / Share PDF'
                      : 'Download Invoice PDF'}
                  </span>
                </button>
              </div>
            </div>

            {/* Document Snapshot Renderer */}
            <div className="max-h-[70vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-slate-800 p-2 sm:p-4 bg-slate-100/50 dark:bg-slate-950/50">
              <DocumentRenderer
                {...getCounterSaleRendererProps(selectedSaleForInvoice)}
              />
            </div>
          </div>
        </Modal>
      )}

      {/* 4. DISCARD UNSAVED SALE MODAL */}
      <Modal
        isOpen={discardModalOpen}
        onClose={() => setDiscardModalOpen(false)}
        title="Discard Counter Sale?"
        maxWidth="sm"
      >
        <div className="space-y-4 text-xs">
          <p className="text-slate-600 dark:text-slate-300">
            You have unsaved changes in this Counter Sale workspace. Are you sure you want to discard this transaction?
          </p>

          <div className="flex justify-end gap-2 pt-2">
            <button
              onClick={() => setDiscardModalOpen(false)}
              className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 font-bold"
            >
              Continue Editing
            </button>
            <button
              onClick={() => {
                setDiscardModalOpen(false);
                setIsCreatingSale(false);
              }}
              className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold"
            >
              Discard Sale
            </button>
          </div>
        </div>
      </Modal>

      {/* 5. SALE DETAILS MODAL (Authoritative & Reusable) */}
      <CounterSaleDetailsModal
        isOpen={detailsModalOpen}
        onClose={() => setDetailsModalOpen(false)}
        sale={activeSale}
        branchName={currentBranch?.branchName}
      />


      {/* 6. STOCK MOVEMENT LOG MODAL */}
      <Modal
        isOpen={stockMovementModalOpen}
        onClose={() => setStockMovementModalOpen(false)}
        title="Inventory Stock Movement Log"
        maxWidth="md"
      >
        <div className="space-y-3 text-xs">
          <div className="bg-indigo-50 dark:bg-indigo-950/60 p-3.5 rounded-2xl border border-indigo-100 dark:border-indigo-900/60 text-indigo-900 dark:text-indigo-200">
            <span className="font-bold block">Audit Trail Entries Created for Sale</span>
            <p className="text-[11px] text-indigo-700 dark:text-indigo-300 mt-0.5">
              These movements reduced active stock receipt balances in inventory.
            </p>
          </div>

          <div className="space-y-2 max-h-60 overflow-y-auto">
            {activeStockMovements.length === 0 ? (
              <p className="text-slate-400 dark:text-slate-500 text-center py-4">No stock movements found.</p>
            ) : (
              activeStockMovements.map((m) => {
                const p = products.find((prod) => prod.id === m.productId);
                return (
                  <div key={m.id} className="p-3 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-800 flex justify-between items-center">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-slate-100">{p?.name || 'Product'}</span>
                      <span className="text-[10px] text-slate-400 dark:text-slate-500 block font-mono">
                        Ref: {m.referenceId} • Type: {m.type}
                      </span>
                    </div>
                    <span className="font-black text-rose-600 dark:text-rose-400 text-sm">{m.quantity} Units</span>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex justify-end pt-2">
            <button
              onClick={() => setStockMovementModalOpen(false)}
              className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800"
            >
              Done
            </button>
          </div>
        </div>
      </Modal>

      {/* BARCODE CAMERA SCANNER MODAL */}
      <BarcodeScanner
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanBarcode={handleBarcodeLookup}
        onRegisterUnknownBarcode={(code) => setQuickRegisterBarcode(code)}
        onFallbackManualSearch={() => {
          setScannerOpen(false);
          setBrowseProductsOpen(true);
        }}
      />

      {/* BROWSE INVENTORY PRODUCTS MODAL */}
      <PosBrowseProductsModal
        isOpen={browseProductsOpen}
        onClose={() => setBrowseProductsOpen(false)}
        products={products}
        onSelectProduct={async (product, qty) => {
          await handleSelectProduct(product, qty);
        }}
      />

      {/* CONNECT PHONE SCANNER MODAL */}
      <ConnectPhoneScannerModal
        isOpen={phoneScannerModalOpen}
        onClose={() => setPhoneScannerModalOpen(false)}
        session={phoneSession}
        status={phoneSessionStatus}
        syncHealth={phoneSyncHealth}
        connectedDevice={phoneConnectedDevice}
        scannedCount={phoneScannedCount}
        lastScannedBarcode={phoneLastBarcode}
        isCreating={isCreatingPhoneSession}
        errorMessage={phoneScannerError}
        onStartNewSession={handleStartPhoneScannerSession}
        onDisconnect={handleDisconnectPhoneScanner}
      />

      {/* PAIR ANDROID PHONE TO DESKTOP POS MODAL */}
      <PairToDesktopModal
        isOpen={pairToDesktopOpen}
        onClose={() => setPairToDesktopOpen(false)}
      />

      {/* MANUAL PRODUCT REGISTRATION MODAL (PRE-FILLED WITH UNKNOWN BARCODE) */}
      <QuickAddProductModal
        isOpen={quickRegisterBarcode !== null}
        onClose={() => setQuickRegisterBarcode(null)}
        initialBarcode={quickRegisterBarcode || ''}
        allowInitialStock={true}
        subtitle="Register scanned barcode product in current workspace catalog."
        onSuccess={async (newProduct) => {
          setProducts((prev) => [newProduct, ...prev]);
          setUnknownBarcodePrompt(null);
          if (getProductStock(newProduct) > 0) {
            await handleSelectProduct(newProduct);
          } else {
            showToast(`"${newProduct.name}" registered with 0 stock. Receive stock before billing.`, 'info');
          }
        }}
      />
    </>
  );
};
