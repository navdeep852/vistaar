import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CameraOff,
  CheckCircle2,
  AlertTriangle,
  Wifi,
  WifiOff,
  Play,
  Square,
  SwitchCamera,
  Keyboard,
  Unplug,
  Barcode,
  Flashlight,
  RefreshCw,
} from 'lucide-react';
import {
  BarcodeFormat,
  BrowserCodeReader,
  BrowserMultiFormatReader,
  IScannerControls,
} from '@zxing/browser';
import { isDuplicateScanWithinCooldown, normalizeBarcode } from '../lib/barcodeUtils';
import { parseScannerPairingParams, PhoneScannerSessionStatus } from '../lib/phoneScannerUtils';
import { phoneScannerService } from '../services/supabase/phoneScannerService';
import { getPlatformInfo } from '../platform';

const SUPPORTED_FORMATS: BarcodeFormat[] = [
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.QR_CODE,
];

function playBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1046.5;
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
  } catch {
    // Ignore audio context blocks on mobile safari
  }
}

export interface MobileRemoteScannerViewProps {
  overrideSessionId?: string;
  overrideToken?: string;
  onExit?: () => void;
}

export const MobileRemoteScannerView: React.FC<MobileRemoteScannerViewProps> = ({
  overrideSessionId,
  overrideToken,
  onExit,
}) => {
  const pairingParams =
    overrideSessionId && overrideToken
      ? { sessionId: overrideSessionId, token: overrideToken }
      : parseScannerPairingParams(typeof window !== 'undefined' ? window.location.search : '');

  const [pairStatus, setPairStatus] = useState<'verifying' | PhoneScannerSessionStatus | 'invalid'>(
    pairingParams ? 'verifying' : 'invalid'
  );
  const [statusMessage, setStatusMessage] = useState<string>(
    pairingParams ? 'Connecting to desktop POS...' : 'Invalid QR code. Scan the QR code shown in desktop POS.'
  );

  const [isScanning, setIsScanning] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [queuedBarcodes, setQueuedBarcodes] = useState<string[]>([]);
  const [manualCode, setManualCode] = useState('');
  const [sentCount, setSentCount] = useState(0);
  const [lastSent, setLastSent] = useState<{ barcode: string; ok: boolean; msg: string } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const seqRef = useRef(0);
  const lastScanRef = useRef<{ barcode: string; timestamp: number } | null>(null);
  const inFlightRef = useRef(false);
  const queueRef = useRef<string[]>([]);

  const stopCamera = useCallback(() => {
    seqRef.current += 1;
    if (controlsRef.current) {
      try {
        controlsRef.current.stop();
      } catch {
        // ignore
      }
      controlsRef.current = null;
    }
    if (videoRef.current?.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      videoRef.current.srcObject = null;
    }
    setTorchEnabled(false);
    setTorchSupported(false);
    setIsScanning(false);
    setIsStarting(false);
  }, []);

  // Validate session on mount
  useEffect(() => {
    let active = true;
    if (!pairingParams) return;

    const deviceLabel =
      typeof navigator !== 'undefined' && /Android|iPhone|iPad/i.test(navigator.userAgent)
        ? navigator.userAgent.includes('iPhone')
          ? 'iPhone Camera'
          : navigator.userAgent.includes('Android')
          ? 'Android Phone'
          : 'Mobile Browser'
        : 'Remote Browser Scanner';

    phoneScannerService
      .validateAndPairPhoneScanner(pairingParams.sessionId, pairingParams.token, deviceLabel)
      .then((res) => {
        if (!active) return;
        if (res.valid) {
          setPairStatus('connected');
          setStatusMessage('Connected to VISTAAR Desktop POS');
        } else {
          setPairStatus(res.status);
          setStatusMessage(res.message);
          stopCamera();
        }
      });

    return () => {
      active = false;
      stopCamera();
    };
  }, []);

  const flushQueuedBarcodes = useCallback(async () => {
    if (!pairingParams || inFlightRef.current || queueRef.current.length === 0) return;
    inFlightRef.current = true;
    setIsSubmitting(true);
    try {
      while (queueRef.current.length > 0) {
        const nextCode = queueRef.current[0];
        const res = await phoneScannerService.submitScannedBarcodeFromPhone(
          pairingParams.sessionId,
          pairingParams.token,
          nextCode
        );
        if (res.accepted) {
          queueRef.current.shift();
          setQueuedBarcodes([...queueRef.current]);
          setSentCount((c) => c + 1);
          setLastSent({ barcode: nextCode, ok: true, msg: 'Synced to POS cart' });
        } else if (
          res.status === 'disconnected' ||
          res.status === 'expired' ||
          res.status === 'unauthorized'
        ) {
          queueRef.current = [];
          setQueuedBarcodes([]);
          setPairStatus(res.status === 'unauthorized' ? 'invalid' : res.status);
          setStatusMessage(res.message);
          stopCamera();
          break;
        } else {
          // Transient network failure — keep remaining queue intact for next online retry
          setLastSent({ barcode: nextCode, ok: false, msg: `${res.message} (Queued)` });
          break;
        }
      }
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  }, [pairingParams, stopCamera]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void flushQueuedBarcodes();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [flushQueuedBarcodes]);

  const transmitBarcode = useCallback(
    async (rawCode: string) => {
      if (!pairingParams || inFlightRef.current) return;
      const clean = normalizeBarcode(rawCode);
      if (!clean) return;

      if (isDuplicateScanWithinCooldown(lastScanRef.current, clean, 1600)) {
        return;
      }
      lastScanRef.current = { barcode: clean, timestamp: Date.now() };

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        queueRef.current = [...queueRef.current, clean];
        setQueuedBarcodes(queueRef.current);
        playBeep();
        setLastSent({
          barcode: clean,
          ok: false,
          msg: `Offline — queued (${queueRef.current.length} pending)`,
        });
        return;
      }

      inFlightRef.current = true;
      setIsSubmitting(true);

      try {
        const res = await phoneScannerService.submitScannedBarcodeFromPhone(
          pairingParams.sessionId,
          pairingParams.token,
          clean
        );
        if (res.accepted) {
          playBeep();
          try {
            navigator.vibrate?.(60);
          } catch {
            // ignore vibration API unavailability
          }
          setSentCount((c) => c + 1);
          setLastSent({ barcode: clean, ok: true, msg: 'Sent to POS cart' });
        } else {
          if (res.status === 'disconnected' || res.status === 'expired' || res.status === 'unauthorized') {
            setPairStatus(res.status === 'unauthorized' ? 'invalid' : res.status);
            setStatusMessage(res.message);
            stopCamera();
            setLastSent({ barcode: clean, ok: false, msg: res.message });
          } else {
            // Network drop / transient outage -> queue automatically for resend
            queueRef.current = [...queueRef.current, clean];
            setQueuedBarcodes(queueRef.current);
            setLastSent({ barcode: clean, ok: false, msg: `Connection unstable — queued (${queueRef.current.length})` });
          }
        }
      } finally {
        inFlightRef.current = false;
        setIsSubmitting(false);
      }
    },
    [pairingParams, stopCamera]
  );

  const startCamera = useCallback(
    async (deviceIdOverride?: string) => {
      if (!videoRef.current || pairStatus !== 'connected') return;
      stopCamera();
      const mySeq = seqRef.current;
      setIsStarting(true);
      setCameraError(null);

      try {
        const platform = getPlatformInfo();
        const win = typeof window !== 'undefined' ? (window as any) : null;
        if (platform.isNativeMobile && win?.Capacitor?.Plugins?.Camera?.requestPermissions) {
          try {
            const perm = await win.Capacitor.Plugins.Camera.requestPermissions({ permissions: ['camera'] });
            if (perm?.camera === 'denied') {
              throw new Error('Camera permission denied in Android settings.');
            }
          } catch (permErr: any) {
            if (/denied/i.test(String(permErr?.message || ''))) throw permErr;
          }
        }

        const reader = new BrowserMultiFormatReader();
        reader.possibleFormats = SUPPORTED_FORMATS;

        try {
          const allVideoDevices = await BrowserCodeReader.listVideoInputDevices();
          if (mySeq === seqRef.current) setDevices(allVideoDevices);
        } catch {
          // enumerate may require granted permission first
        }

        const onDecode = (result: any) => {
          if (mySeq !== seqRef.current || !result) return;
          const text = result.getText ? result.getText() : String(result);
          if (text) {
            transmitBarcode(text);
          }
        };

        const targetDeviceId = deviceIdOverride || selectedDeviceId;
        const controls = targetDeviceId
          ? await reader.decodeFromVideoDevice(targetDeviceId, videoRef.current, onDecode)
          : await reader.decodeFromConstraints(
              { video: { facingMode: { ideal: 'environment' } }, audio: false },
              videoRef.current,
              onDecode
            );

        if (mySeq !== seqRef.current) {
          controls.stop();
          return;
        }

        controlsRef.current = controls;
        setIsScanning(true);
        setIsStarting(false);

        try {
          const stream = videoRef.current?.srcObject as MediaStream | null;
          const track = stream?.getVideoTracks?.()[0];
          const caps = (track?.getCapabilities?.() as any) || {};
          if (mySeq === seqRef.current) {
            setTorchSupported(Boolean(caps?.torch));
          }
        } catch {
          setTorchSupported(false);
        }

        try {
          const allVideoDevices = await BrowserCodeReader.listVideoInputDevices();
          if (mySeq === seqRef.current) setDevices(allVideoDevices);
        } catch {
          // ignore
        }
      } catch (err: any) {
        if (mySeq !== seqRef.current) return;
        stopCamera();
        const msg = String(err?.message || err || '');
        if (/permission|denied|notallowed/i.test(msg)) {
          setCameraError('Camera permission denied. Allow camera access in your mobile browser and tap Start Camera.');
        } else if (/https|secure/i.test(msg)) {
          setCameraError('Camera scanning requires HTTPS.');
        } else {
          setCameraError(msg || 'Unable to start camera. You can still type barcodes below.');
        }
      }
    },
    [pairStatus, selectedDeviceId, stopCamera, transmitBarcode]
  );

  const handleSwitchCamera = async () => {
    if (devices.length < 2) return;
    const idx = devices.findIndex((d) => d.deviceId === selectedDeviceId);
    const next = devices[(idx + 1) % devices.length];
    if (next) {
      setSelectedDeviceId(next.deviceId);
      if (isScanning) {
        await startCamera(next.deviceId);
      }
    }
  };

  const handleToggleTorch = async () => {
    try {
      const stream = videoRef.current?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks?.()[0];
      if (!track) return;
      const next = !torchEnabled;
      await track.applyConstraints({ advanced: [{ torch: next }] } as any);
      setTorchEnabled(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleDisconnect = async () => {
    stopCamera();
    if (pairingParams) {
      await phoneScannerService.disconnectPairingSession(pairingParams.sessionId, pairingParams.token);
    }
    setPairStatus('disconnected');
    setStatusMessage('Disconnected from desktop POS. You may close this tab.');
    if (onExit) onExit();
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualCode.trim()) return;
    await transmitBarcode(manualCode);
    setManualCode('');
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center p-4">
      <div className="w-full max-w-md space-y-4">
        {/* Header */}
        <div className="flex items-center justify-between p-4 rounded-2xl bg-slate-900 border border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-blue-600/20 text-blue-400 flex items-center justify-center">
              <Barcode className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-sm font-black tracking-tight">VISTAAR Phone Scanner</h1>
              <p className="text-[11px] text-slate-400">{statusMessage}</p>
            </div>
          </div>

          {pairStatus === 'connected' ? (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-400 text-[11px] font-bold">
              <Wifi className="w-3.5 h-3.5" /> Live
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-rose-500/15 text-rose-400 text-[11px] font-bold">
              <WifiOff className="w-3.5 h-3.5" /> {pairStatus}
            </span>
          )}
        </div>

        {/* Invalid / Disconnected State */}
        {pairStatus !== 'connected' && pairStatus !== 'verifying' && (
          <div className="p-6 rounded-2xl bg-slate-900 border border-rose-900/60 text-center space-y-2">
            <AlertTriangle className="w-9 h-9 text-rose-400 mx-auto" />
            <h2 className="text-sm font-extrabold text-white">Scanner Session Inactive</h2>
            <p className="text-xs text-slate-400">{statusMessage}</p>
          </div>
        )}

        {/* Active Scanner Viewfinder */}
        {pairStatus === 'connected' && (
          <>
            <div className="relative rounded-2xl overflow-hidden bg-black border border-slate-800 aspect-[4/3] flex items-center justify-center">
              <video
                ref={videoRef}
                muted
                playsInline
                autoPlay
                className={`w-full h-full object-cover ${isScanning ? 'block' : 'hidden'}`}
              />
              {!isScanning && (
                <div className="text-center p-6 space-y-3">
                  <CameraOff className="w-10 h-10 text-slate-500 mx-auto" />
                  <p className="text-xs text-slate-300 font-semibold">
                    Tap <span className="text-blue-400 font-bold">Start Camera</span> to scan retail barcodes directly into desktop POS.
                  </p>
                </div>
              )}
              {isScanning && (
                <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                  <div className="w-60 h-32 border-2 border-emerald-400/90 rounded-2xl shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
                </div>
              )}
            </div>

            {cameraError && (
              <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-800 text-rose-200 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-400" />
                <span>{cameraError}</span>
              </div>
            )}

            {/* Camera Controls */}
            <div className="flex flex-wrap items-center gap-2">
              {!isScanning ? (
                <button
                  type="button"
                  onClick={() => startCamera()}
                  disabled={isStarting}
                  className="flex-1 py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Play className="w-4 h-4" />
                  <span>{isStarting ? 'Starting Camera...' : 'Start Camera'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopCamera}
                  className="flex-1 py-3 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Square className="w-4 h-4" />
                  <span>Pause Camera</span>
                </button>
              )}

              {devices.length > 1 && (
                <button
                  type="button"
                  onClick={handleSwitchCamera}
                  className="py-3 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <SwitchCamera className="w-4 h-4" />
                  <span>Flip</span>
                </button>
              )}

              {isScanning && torchSupported && (
                <button
                  type="button"
                  onClick={() => void handleToggleTorch()}
                  className={`py-3 px-3.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
                    torchEnabled
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-slate-800 hover:bg-slate-700 text-white'
                  }`}
                >
                  <Flashlight className="w-4 h-4" />
                  <span>{torchEnabled ? 'Flash On' : 'Flash'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleDisconnect}
                className="py-3 px-3.5 rounded-xl bg-slate-800 hover:bg-rose-900/70 text-rose-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <Unplug className="w-4 h-4" />
                <span>Disconnect</span>
              </button>
            </div>

            {(!isOnline || queuedBarcodes.length > 0) && (
              <div className="p-3 rounded-xl bg-amber-950/60 border border-amber-800 text-amber-200 text-xs flex items-center justify-between gap-2">
                <span>
                  {!isOnline
                    ? `Offline — ${queuedBarcodes.length} scan(s) queued for auto-sync`
                    : `${queuedBarcodes.length} scan(s) pending sync`}
                </span>
                {isOnline && queuedBarcodes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void flushQueuedBarcodes()}
                    className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Sync Now</span>
                  </button>
                )}
              </div>
            )}

            {/* Last Sent Feedback & Count */}
            <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2 min-w-0">
                {lastSent ? (
                  <>
                    {lastSent.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <span className="font-mono font-bold block truncate">{lastSent.barcode}</span>
                      <span className="text-[11px] text-slate-400">{lastSent.msg}</span>
                    </div>
                  </>
                ) : (
                  <span className="text-slate-400">Ready — point rear camera at any product barcode</span>
                )}
              </div>
              <span className="px-2.5 py-1 rounded-lg bg-slate-800 font-black text-blue-400 shrink-0">
                {sentCount} sent
              </span>
            </div>

            {/* Manual Barcode Entry Fallback */}
            <form onSubmit={handleManualSubmit} className="flex gap-2">
              <div className="relative flex-1">
                <Keyboard className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Or type barcode & tap Send..."
                  className="w-full pl-9 pr-3 py-2.5 bg-slate-900 border border-slate-800 rounded-xl text-xs font-mono font-bold text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <button
                type="submit"
                disabled={isSubmitting || !manualCode.trim()}
                className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs disabled:opacity-50 cursor-pointer"
              >
                Send
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
};

export default MobileRemoteScannerView;
