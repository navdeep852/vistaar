import React, { useState } from 'react';
import { QrCode, Link2, ArrowLeft } from 'lucide-react';
import { Modal } from './Modal';
import { BarcodeScanner, BarcodeScanOutcome } from './BarcodeScanner';
import { MobileRemoteScannerView } from '../views/MobileRemoteScannerView';
import { parsePairingUrlFromQrText, PairingUrlParams } from '../lib/phoneScannerUtils';
import { showToast } from './Toast';

export interface PairToDesktopModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const PairToDesktopModal: React.FC<PairToDesktopModalProps> = ({ isOpen, onClose }) => {
  const [pairedParams, setPairedParams] = useState<PairingUrlParams | null>(null);
  const [scanningQr, setScanningQr] = useState(false);
  const [manualUrl, setManualUrl] = useState('');

  const handleClose = () => {
    setScanningQr(false);
    setPairedParams(null);
    setManualUrl('');
    onClose();
  };

  const handlePairText = (rawText: string): BarcodeScanOutcome => {
    const parsed = parsePairingUrlFromQrText(rawText);
    if (!parsed) {
      showToast('QR code is not a valid VISTAAR POS pairing code.', 'error');
      return {
        status: 'error',
        barcode: rawText,
        message: 'Not a valid VISTAAR POS pairing QR code.',
      };
    }

    setScanningQr(false);
    setPairedParams(parsed);
    return {
      status: 'added',
      barcode: parsed.sessionId,
      productName: 'Desktop POS Session',
      message: 'Connected to Desktop POS.',
    };
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualUrl.trim()) return;
    handlePairText(manualUrl);
  };

  if (pairedParams) {
    return (
      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        title="Paired Desktop Scanner Mode"
        maxWidth="lg"
      >
        <div className="space-y-3">
          <button
            type="button"
            onClick={handleClose}
            className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Android POS</span>
          </button>
          <MobileRemoteScannerView
            overrideSessionId={pairedParams.sessionId}
            overrideToken={pairedParams.token}
            onExit={handleClose}
          />
        </div>
      </Modal>
    );
  }

  return (
    <>
      <Modal
        isOpen={isOpen && !scanningQr}
        onClose={handleClose}
        title="Pair Phone to Desktop POS"
        maxWidth="md"
      >
        <div className="space-y-4 text-xs">
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            Scan the QR code shown under <strong>Connect Phone Scanner</strong> on your VISTAAR Desktop POS to send barcodes from this Android phone directly to the desktop billing cart.
          </p>

          <button
            type="button"
            onClick={() => setScanningQr(true)}
            className="w-full min-h-[48px] py-3 px-4 rounded-2xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold flex items-center justify-center gap-2 shadow-md shadow-indigo-600/20 cursor-pointer"
          >
            <QrCode className="w-4 h-4" />
            <span>Scan Desktop POS Pairing QR</span>
          </button>

          <form onSubmit={handleManualSubmit} className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <label className="block text-[10px] font-bold uppercase text-slate-500">
              Or Paste Pairing Link
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Link2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                  placeholder="https://vistaar.grovyx.com/scan?session=..."
                  className="w-full pl-9 pr-3 py-2.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>
              <button
                type="submit"
                disabled={!manualUrl.trim()}
                className="px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-slate-800 text-white font-bold disabled:opacity-50 cursor-pointer"
              >
                Pair
              </button>
            </div>
          </form>
        </div>
      </Modal>

      <BarcodeScanner
        isOpen={isOpen && scanningQr}
        onClose={() => setScanningQr(false)}
        onScanBarcode={async (code) => handlePairText(code)}
      />
    </>
  );
};

export default PairToDesktopModal;
