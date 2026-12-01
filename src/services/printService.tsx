import React from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentRenderer, DocumentRendererProps } from '../components/DocumentRenderer';
import { CounterSale } from '../types';

/**
 * Triggers isolated A4 printing for Quotations & Invoices.
 * 
 * 1. Creates/clears a dedicated #printable-document-root on body.
 * 2. Injects dynamic @page CSS rule for orientation ('portrait' vs 'landscape').
 * 3. Mounts DocumentRenderer with target props into the isolated container.
 * 4. Invokes window.print() after rendering.
 * 5. Cleans up mount target and style rules after printing.
 */
export function printDocument(props: DocumentRendererProps) {
  const isMasterTemplate = props.templateId === 'inv-master-template';
  const orientation = isMasterTemplate ? 'landscape' : (props.customization?.orientation || 'portrait');

  // 1. Remove any existing print mount root & style tag
  const existingRoot = document.getElementById('printable-document-root');
  if (existingRoot) {
    existingRoot.remove();
  }
  const existingStyle = document.getElementById('printable-document-style');
  if (existingStyle) {
    existingStyle.remove();
  }

  // 2. Inject dynamic @page style rule for orientation
  const styleEl = document.createElement('style');
  styleEl.id = 'printable-document-style';
  styleEl.innerHTML = `
    @media print {
      @page {
        size: A4 ${orientation};
        margin: 0;
      }
      body > *:not(#printable-document-root) {
        display: none !important;
      }
      #printable-document-root {
        display: block !important;
        position: absolute !important;
        top: 0 !important;
        left: 0 !important;
        width: ${orientation === 'landscape' ? '297mm' : '210mm'} !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff !important;
        box-shadow: none !important;
      }
    }
  `;
  document.head.appendChild(styleEl);

  // 3. Create isolated container element
  const printContainer = document.createElement('div');
  printContainer.id = 'printable-document-root';
  document.body.appendChild(printContainer);

  // 4. Mount DocumentRenderer inside isolated container
  const root = createRoot(printContainer);

  // Pass printMode=true to DocumentRenderer so it renders at 100% mm dimensions without preview scaling/margins
  root.render(
    <React.StrictMode>
      <DocumentRenderer {...props} isPrintMode={true} />
    </React.StrictMode>
  );

  // 5. Allow DOM & images to settle before triggering print
  setTimeout(() => {
    window.print();

    // Clean up after print dialog closes
    setTimeout(() => {
      try {
        root.unmount();
        printContainer.remove();
        styleEl.remove();
      } catch (e) {
        // Ignore cleanup errors if already removed
      }
    }, 1000);
  }, 250);
}

/**
 * Triggers isolated A4 Landscape printing for GST E-Way Bills.
 */
export function printEwayBill(ewayBill: any) {
  // 1. Remove any existing print mount root & style tag
  const existingRoot = document.getElementById('printable-document-root');
  if (existingRoot) existingRoot.remove();
  const existingStyle = document.getElementById('printable-document-style');
  if (existingStyle) existingStyle.remove();

  // 2. Inject dynamic @page CSS for strict A4 Landscape
  const styleEl = document.createElement('style');
  styleEl.id = 'printable-document-style';
  styleEl.innerHTML = `
    @media print {
      @page {
        size: A4 landscape;
        margin: 8mm;
      }
      body > *:not(#printable-document-root) {
        display: none !important;
      }
      #printable-document-root {
        display: block !important;
        position: absolute !important;
        top: 0 !important;
        left: 0 !important;
        width: 100% !important;
        max-width: none !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff !important;
        color: #000000 !important;
        box-shadow: none !important;
      }
    }
  `;
  document.head.appendChild(styleEl);

  // 3. Create isolated container element
  const printContainer = document.createElement('div');
  printContainer.id = 'printable-document-root';
  document.body.appendChild(printContainer);

  // 4. Import & Mount EwayBillPrintDocument inside isolated container
  import('../components/eway/EwayBillPrintDocument').then(({ EwayBillPrintDocument }) => {
    const root = createRoot(printContainer);
    root.render(
      <React.StrictMode>
        <EwayBillPrintDocument ewayBill={ewayBill} isPrintMode={true} />
      </React.StrictMode>
    );

    // 5. Trigger browser print after rendering
    setTimeout(() => {
      window.print();
      setTimeout(() => {
        try {
          root.unmount();
          printContainer.remove();
          styleEl.remove();
        } catch (e) {}
      }, 1000);
    }, 250);
  });
}

function escapeReceiptHtml(value: string | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Triggers isolated 80mm or 58mm thermal POS receipt printing via system print dialog.
 * Preserves all A4 DocumentRenderer templates untouched.
 */
export function printCounterSaleThermalReceipt(
  sale: CounterSale,
  settings?: any,
  paperWidthMm: 80 | 58 = 80
) {
  const existingRoot = document.getElementById('printable-document-root');
  if (existingRoot) existingRoot.remove();
  const existingStyle = document.getElementById('printable-document-style');
  if (existingStyle) existingStyle.remove();

  const widthCss = `${paperWidthMm}mm`;
  const styleEl = document.createElement('style');
  styleEl.id = 'printable-document-style';
  styleEl.innerHTML = `
    @media print {
      @page {
        size: ${widthCss} auto;
        margin: 2mm;
      }
      body > *:not(#printable-document-root) {
        display: none !important;
      }
      #printable-document-root {
        display: block !important;
        position: absolute !important;
        top: 0 !important;
        left: 0 !important;
        width: ${widthCss} !important;
        margin: 0 !important;
        padding: 2mm !important;
        background: #ffffff !important;
        color: #000000 !important;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace !important;
        font-size: ${paperWidthMm === 58 ? '10px' : '11px'} !important;
        line-height: 1.35 !important;
      }
    }
  `;
  document.head.appendChild(styleEl);

  const companyName = escapeReceiptHtml(settings?.legalName || settings?.companyName || 'VISTAAR Store');
  const gstin = settings?.gstin ? `<div>GSTIN: ${escapeReceiptHtml(settings.gstin)}</div>` : '';
  const phone = settings?.phone ? `<div>Tel: ${escapeReceiptHtml(settings.phone)}</div>` : '';
  const addrParts = [settings?.address, settings?.city, settings?.state].filter(Boolean).join(', ');
  const address = addrParts ? `<div>${escapeReceiptHtml(addrParts)}</div>` : '';

  const items = Array.isArray(sale.items) ? sale.items : [];
  const itemRowsHtml = items
    .map((item) => {
      const name = escapeReceiptHtml(item.productNameSnapshot || 'Item');
      const qtyUnit = `${Number(item.quantity) || 0} ${escapeReceiptHtml(item.unit || 'Pcs')}`;
      const rate = (Number(item.rate) || 0).toFixed(2);
      const amt = (Number(item.amount) || 0).toFixed(2);
      const disc = Number(item.discountAmount) || 0;
      const taxPct = Number(item.taxPercent) || 0;
      const metaParts: string[] = [];
      if (disc > 0) metaParts.push(`Disc -₹${disc.toFixed(2)}`);
      if (taxPct > 0) metaParts.push(`GST ${taxPct}%`);
      const metaHtml =
        metaParts.length > 0
          ? `<div style="font-size:9px;color:#444;">${escapeReceiptHtml(metaParts.join(' • '))}</div>`
          : '';

      return `
        <tr>
          <td style="padding:3px 0;vertical-align:top;">
            <div style="font-weight:700;">${name}</div>
            <div style="font-size:10px;">${qtyUnit} x ₹${rate}</div>
            ${metaHtml}
          </td>
          <td style="padding:3px 0;vertical-align:top;text-align:right;font-weight:700;">₹${amt}</td>
        </tr>
      `;
    })
    .join('');

  const subtotal = (Number(sale.subtotal) || 0).toFixed(2);
  const discountAmt = (Number(sale.discountAmount) || 0).toFixed(2);
  const taxAmt = (Number(sale.taxAmount) || 0).toFixed(2);
  const finalTotal = (Number(sale.finalTotal) || 0).toFixed(2);
  const receivedAmt = (
    sale.amountReceived !== undefined ? Number(sale.amountReceived) : Number(sale.finalTotal) || 0
  ).toFixed(2);
  const balanceAmt = (Number(sale.balanceAmount) || 0).toFixed(2);

  const printContainer = document.createElement('div');
  printContainer.id = 'printable-document-root';
  printContainer.innerHTML = `
    <div style="width:${widthCss};color:#000;background:#fff;">
      <div style="text-align:center;border-bottom:1px dashed #000;padding-bottom:6px;margin-bottom:6px;">
        <div style="font-size:14px;font-weight:900;">${companyName}</div>
        ${address}
        ${phone}
        ${gstin}
      </div>
      <div style="font-size:10px;border-bottom:1px dashed #000;padding-bottom:5px;margin-bottom:6px;">
        <div><strong>Inv:</strong> ${escapeReceiptHtml(sale.invoiceNumber || sale.saleNumber)}</div>
        <div><strong>Date:</strong> ${escapeReceiptHtml(sale.saleDate)}</div>
        <div><strong>Cust:</strong> ${escapeReceiptHtml(sale.customerName || 'Walk-in Customer')}</div>
        ${sale.phoneNumber ? `<div><strong>Ph:</strong> ${escapeReceiptHtml(sale.phoneNumber)}</div>` : ''}
      </div>
      <table style="width:100%;border-collapse:collapse;border-bottom:1px dashed #000;margin-bottom:6px;">
        <thead>
          <tr style="border-bottom:1px dashed #000;font-size:10px;">
            <th style="text-align:left;padding-bottom:3px;">Item</th>
            <th style="text-align:right;padding-bottom:3px;">Amt</th>
          </tr>
        </thead>
        <tbody>${itemRowsHtml}</tbody>
      </table>
      <div style="font-size:11px;border-bottom:1px dashed #000;padding-bottom:6px;margin-bottom:6px;">
        <div style="display:flex;justify-content:space-between;"><span>Subtotal</span><span>₹${subtotal}</span></div>
        ${Number(sale.discountAmount) > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Discount</span><span>-₹${discountAmt}</span></div>` : ''}
        ${Number(sale.taxAmount) > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Tax/GST</span><span>+₹${taxAmt}</span></div>` : ''}
        <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:900;margin-top:4px;border-top:1px solid #000;padding-top:4px;">
          <span>TOTAL</span><span>₹${finalTotal}</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:10px;margin-top:3px;">
          <span>Paid (${escapeReceiptHtml(sale.paymentMethod || 'Cash')})</span><span>₹${receivedAmt}</span>
        </div>
        ${Number(sale.balanceAmount) > 0 ? `<div style="display:flex;justify-content:space-between;font-size:10px;font-weight:700;"><span>Balance</span><span>₹${balanceAmt}</span></div>` : ''}
      </div>
      <div style="text-align:center;font-size:10px;margin-top:6px;">
        Thank you for shopping with us!
      </div>
    </div>
  `;
  document.body.appendChild(printContainer);

  setTimeout(() => {
    window.print();
    setTimeout(() => {
      try {
        printContainer.remove();
        styleEl.remove();
      } catch {}
    }, 1000);
  }, 150);
}

