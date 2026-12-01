import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Smartphone,
  QrCode,
  Wifi,
  WifiOff,
  RefreshCw,
  Copy,
  Check,
  Clock,
  Unplug,
  AlertCircle,
} from 'lucide-react';
import { Modal } from './Modal';
import { PosScannerPairingSession } from '../services/supabase/phoneScannerService';
import { PhoneScannerSessionStatus } from '../lib/phoneScannerUtils';
import { showToast } from './Toast';

export interface ConnectPhoneScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  session: PosScannerPairingSession | null;
  status: PhoneScannerSessionStatus;
  syncHealth?: 'realtime' | 'polling' | 'reconnecting';
  connectedDevice?: string;
  scannedCount: number;
  lastScannedBarcode?: string;
  isCreating: boolean;
  errorMessage?: string | null;
  onStartNewSession: () => Promise<void> | void;
  onDisconnect: () => Promise<void> | void;
}

export const ConnectPhoneScannerModal: React.FC<ConnectPhoneScannerModalProps> = ({
  isOpen,
  onClose,
  session,
  status,
  syncHealth = 'realtime',
  connectedDevice,
  scannedCount,
  lastScannedBarcode,
  isCreating,
  errorMessage,
  onStartNewSession,
  onDisconnect,
}) => {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    if (isOpen && session?.pairingUrl) {
      QRCode.toDataURL(session.pairingUrl, {
        width: 240,
        margin: 2,
        color: { dark: '#0f172a', light: '#ffffff' },
      })
        .then((url) => {
          if (active) setQrDataUrl(url);
        })
        .catch(() => {
          if (active) setQrDataUrl('');
        });
    } else {
      setQrDataUrl('');
    }
    return () => {
      active = false;
    };
  }, [isOpen, session?.pairingUrl]);

  const handleCopyUrl = async () => {
    if (!session?.pairingUrl) return;
    try {
      await navigator.clipboard.writeText(session.pairingUrl);
      setCopied(true);
      showToast('Scanner link copied', 'success');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast('Copy failed. Scan the QR code directly.', 'info');
    }
  };

  const expiresDisplay = session?.expiresAt
    ? new Date(session.expiresAt).toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Connect Phone Barcode Scanner"
      maxWidth="lg"
    >
      <div className="space-y-4 text-xs">
        <div className="p-3.5 rounded-2xl bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-900/60 flex items-start gap-3">
          <Smartphone className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-extrabold text-indigo-950 dark:text-indigo-100">
              Use Any Smartphone Over Internet or Wi-Fi
            </p>
            <p className="text-[11px] text-indigo-800 dark:text-indigo-300 leading-relaxed">
              Scan this temporary QR code with your phone camera. Barcodes scanned on the phone appear instantly in this POS cart. No app login or catalog data is shared with the phone.
            </p>
          </div>
        </div>

        {/* Status Banner */}
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2">
            {status === 'connected' ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 font-extrabold text-[11px]">
                <Wifi className="w-3.5 h-3.5" />
                Connected{connectedDevice ? ` • ${connectedDevice}` : ''}
              </span>
            ) : status === 'waiting' ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 font-extrabold text-[11px]">
                <QrCode className="w-3.5 h-3.5" />
                Waiting for Phone Scan...
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300 font-extrabold text-[11px]">
                <WifiOff className="w-3.5 h-3.5" />
                {status === 'expired' ? 'Session Expired' : 'Disconnected'}
              </span>
            )}

            {expiresDisplay && (status === 'waiting' || status === 'connected') && (
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                <Clock className="w-3 h-3" />
                Expires at {expiresDisplay}
              </span>
            )}

            {(status === 'waiting' || status === 'connected') && (
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  syncHealth === 'realtime'
                    ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400'
                    : syncHealth === 'polling'
                    ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300'
                    : 'bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400'
                }`}
              >
                {syncHealth === 'realtime'
                  ? 'Realtime Live'
                  : syncHealth === 'polling'
                  ? 'Polling Fallback'
                  : 'Reconnecting...'}
              </span>
            )}
          </div>

          <div className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
            Received: <span className="text-blue-600 dark:text-blue-400 font-black">{scannedCount}</span>
            {lastScannedBarcode ? ` • Last: ${lastScannedBarcode}` : ''}
          </div>
        </div>

        {errorMessage && (
          <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-center gap-2 font-semibold">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* QR Code Area */}
        <div className="flex flex-col items-center justify-center p-5 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
          {isCreating ? (
            <div className="w-56 h-56 flex flex-col items-center justify-center gap-2 text-slate-400">
              <RefreshCw className="w-7 h-7 animate-spin text-blue-500" />
              <span className="font-semibold">Generating pairing QR...</span>
            </div>
          ) : session && (status === 'waiting' || status === 'connected') && qrDataUrl ? (
            <>
              <div className="p-3 bg-white rounded-2xl shadow-sm border border-slate-200">
                <img
                  src={qrDataUrl}
                  alt="Pair smartphone barcode scanner QR code"
                  className="w-52 h-52 block"
                />
              </div>
              <div className="flex items-center gap-2 max-w-full">
                <button
                  type="button"
                  onClick={handleCopyUrl}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-bold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? 'Link Copied' : 'Copy Pairing Link'}</span>
                </button>
              </div>
            </>
          ) : (
            <div className="py-8 text-center space-y-3">
              <p className="text-slate-500 dark:text-slate-400 font-semibold">
                No active phone scanner session.
              </p>
              <button
                type="button"
                onClick={onStartNewSession}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Generate New QR Code</span>
              </button>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            {(status === 'waiting' || status === 'connected') && session && (
              <button
                type="button"
                onClick={onDisconnect}
                className="px-3.5 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-rose-700 dark:text-rose-300 font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Unplug className="w-3.5 h-3.5" />
                <span>Disconnect Phone</span>
              </button>
            )}
            <button
              type="button"
              onClick={onStartNewSession}
              disabled={isCreating}
              className="px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCreating ? 'animate-spin' : ''}`} />
              <span>Regenerate QR</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold cursor-pointer"
          >
            {status === 'connected' ? 'Keep Connected & Continue Billing' : 'Close'}
          </button>
        </div>
      </div>
    </Modal>
  );
};

export default ConnectPhoneScannerModal;
