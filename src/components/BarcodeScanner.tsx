import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Barcode,
  Camera,
  CameraOff,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  RotateCcw,
  Plus,
  Search,
  X,
  Play,
  Square,
  SwitchCamera,
  Keyboard,
  Flashlight,
} from 'lucide-react';
import {
  BarcodeFormat,
  BrowserCodeReader,
  BrowserMultiFormatReader,
  IScannerControls,
} from '@zxing/browser';
import { normalizeBarcode, normalizeBarcodeKey } from '../lib/barcodeUtils';
import { getPlatformInfo } from '../platform';

function playScanFeedbackBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1046.5;
    gain.gain.setValueAtTime(0.1, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.1);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.11);
  } catch {
    // Audio feedback is optional
  }
}

export type BarcodeScanOutcomeStatus =
  | 'added'
  | 'incremented'
  | 'unknown'
  | 'out_of_stock'
  | 'error';

export interface BarcodeScanOutcome {
  status: BarcodeScanOutcomeStatus;
  barcode: string;
  productName?: string;
  quantity?: number;
  message: string;
}

export interface BarcodeScannerProps {
  isOpen: boolean;
  onClose: () => void;
  onScanBarcode: (barcode: string) => Promise<BarcodeScanOutcome> | BarcodeScanOutcome;
  onRegisterUnknownBarcode?: (barcode: string) => void;
  onFallbackManualSearch?: () => void;
}

const SUPPORTED_BARCODE_FORMATS: BarcodeFormat[] = [
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.QR_CODE,
];

function formatCameraError(err: any): string {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || '');

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /permission|denied/i.test(msg)) {
    return 'Camera permission denied. Allow camera access in your browser or device settings and click Start Camera, or use the barcode input field below.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || /requested device not found|no camera/i.test(msg)) {
    return 'No compatible camera was found on this device. You can still scan with a USB/Bluetooth barcode scanner or type the barcode below.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is currently in use by another application. Close other camera apps and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'Requested rear camera mode is unavailable on this device. Retrying with default camera failed.';
  }
  if (/secure context|https/i.test(msg)) {
    return 'Camera access requires a secure (HTTPS / localhost) context.';
  }
  return msg || 'Unable to start camera preview. Use the barcode input field or manual catalog search below.';
}

export const BarcodeScanner: React.FC<BarcodeScannerProps> = ({
  isOpen,
  onClose,
  onScanBarcode,
  onRegisterUnknownBarcode,
  onFallbackManualSearch,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const controlsRef = useRef<IScannerControls | null>(null);
  const readerRef = useRef<BrowserMultiFormatReader | null>(null);
  const sessionSeqRef = useRef<number>(0);

  // Duplicate & re-arm guards:
  // `activeHoldKeyRef` holds the barcode currently in front of the lens so holding an item
  // does not fire repeated cart additions. Clicking "Re-arm" clears it for intentional rescan;
  // pointing at a different barcode after cooldown switches automatically.
  const activeHoldKeyRef = useRef<string | null>(null);
  const lastScanTimeRef = useRef<number>(0);
  const processingScanRef = useRef<boolean>(false);

  const [cameraStatus, setCameraStatus] = useState<'idle' | 'starting' | 'active' | 'stopped' | 'error'>('idle');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [lastOutcome, setLastOutcome] = useState<BarcodeScanOutcome | null>(null);
  const [manualInput, setManualInput] = useState<string>('');
  const [isHoldingSameBarcode, setIsHoldingSameBarcode] = useState<boolean>(false);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchEnabled, setTorchEnabled] = useState<boolean>(false);
  const [continuousMode, setContinuousMode] = useState<boolean>(() => getPlatformInfo().isNativeMobile);
  const continuousRearmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopCamera = useCallback(() => {
    sessionSeqRef.current += 1;
    if (continuousRearmTimerRef.current) {
      clearTimeout(continuousRearmTimerRef.current);
      continuousRearmTimerRef.current = null;
    }

    try {
      controlsRef.current?.stop();
    } catch {
      // Ignore cleanup errors
    }
    controlsRef.current = null;

    if (videoRef.current) {
      const stream = videoRef.current.srcObject as MediaStream | null;
      if (stream && typeof stream.getTracks === 'function') {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            // Ignore track stop failure
          }
        });
      }
      videoRef.current.srcObject = null;
    }

    setTorchEnabled(false);
    setTorchSupported(false);

    try {
      BrowserCodeReader.releaseAllStreams();
    } catch {
      // Ignore release errors
    }
  }, []);

  const handleClose = useCallback(() => {
    stopCamera();
    setCameraStatus('idle');
    setCameraError(null);
    setLastOutcome(null);
    setManualInput('');
    activeHoldKeyRef.current = null;
    setIsHoldingSameBarcode(false);
    processingScanRef.current = false;
    onClose();
  }, [stopCamera, onClose]);

  const dispatchScannedCode = useCallback(
    async (rawCode: string, source: 'camera' | 'manual') => {
      const normalized = normalizeBarcode(rawCode);
      if (!normalized || processingScanRef.current) return;

      const key = normalizeBarcodeKey(normalized);
      const now = Date.now();

      if (source === 'camera') {
        if (activeHoldKeyRef.current === key) {
          return;
        }
        if (activeHoldKeyRef.current && now - lastScanTimeRef.current < 900) {
          return;
        }
      }

      processingScanRef.current = true;
      lastScanTimeRef.current = now;
      if (source === 'camera') {
        activeHoldKeyRef.current = key;
        setIsHoldingSameBarcode(true);
      }

      try {
        const outcome = await onScanBarcode(normalized);
        setLastOutcome(outcome);
        if (outcome.status === 'added' || outcome.status === 'incremented') {
          playScanFeedbackBeep();
          try {
            navigator.vibrate?.(50);
          } catch {
            // Ignore vibration unavailability
          }
        }
        if (source === 'camera' && continuousMode) {
          if (continuousRearmTimerRef.current) clearTimeout(continuousRearmTimerRef.current);
          continuousRearmTimerRef.current = setTimeout(() => {
            activeHoldKeyRef.current = null;
            setIsHoldingSameBarcode(false);
          }, 1500);
        }
      } catch (err: any) {
        setLastOutcome({
          status: 'error',
          barcode: normalized,
          message: err?.message || 'Failed to process scanned barcode.',
        });
      } finally {
        processingScanRef.current = false;
      }
    },
    [onScanBarcode, continuousMode]
  );

  const handleRearmScanner = useCallback(() => {
    activeHoldKeyRef.current = null;
    setIsHoldingSameBarcode(false);
    lastScanTimeRef.current = 0;
  }, []);

  const startCamera = useCallback(
    async (explicitDeviceId?: string) => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setCameraStatus('error');
        setCameraError(
          'Camera preview is unavailable in this environment (requires HTTPS / localhost camera support). Use the barcode input below instead.'
        );
        return;
      }

      if (!videoRef.current) return;

      stopCamera();
      const mySessionSeq = sessionSeqRef.current;

      setCameraStatus('starting');
      setCameraError(null);

      try {
        const platform = getPlatformInfo();
        const win = typeof window !== 'undefined' ? (window as any) : null;
        if (platform.isNativeMobile && win?.Capacitor?.Plugins?.Camera?.requestPermissions) {
          try {
            const permRes = await win.Capacitor.Plugins.Camera.requestPermissions({ permissions: ['camera'] });
            if (permRes?.camera === 'denied') {
              throw Object.assign(new Error('Camera permission denied in Android settings.'), {
                name: 'NotAllowedError',
              });
            }
          } catch (permErr: any) {
            if (permErr?.name === 'NotAllowedError') throw permErr;
          }
        }

        if (!readerRef.current) {
          const reader = new BrowserMultiFormatReader(undefined, {
            delayBetweenScanAttempts: 200,
            delayBetweenScanSuccess: 600,
          });
          reader.possibleFormats = SUPPORTED_BARCODE_FORMATS;
          readerRef.current = reader;
        }

        const reader = readerRef.current;
        const constraints: MediaStreamConstraints = explicitDeviceId
          ? {
              audio: false,
              video: {
                deviceId: { exact: explicitDeviceId },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
            }
          : {
              audio: false,
              video: {
                facingMode: { ideal: 'environment' },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
            };

        const controls = await reader.decodeFromConstraints(
          constraints,
          videoRef.current,
          (result, _err) => {
            if (sessionSeqRef.current !== mySessionSeq) return;
            if (result) {
              const text = result.getText();
              if (text) {
                void dispatchScannedCode(text, 'camera');
              }
            }
          }
        );

        // If modal closed or restarted while awaiting permission/stream, stop immediately
        if (sessionSeqRef.current !== mySessionSeq) {
          try {
            controls.stop();
          } catch {
            // Ignore
          }
          const leftover = videoRef.current?.srcObject as MediaStream | null;
          leftover?.getTracks().forEach((t) => t.stop());
          if (videoRef.current) videoRef.current.srcObject = null;
          return;
        }

        controlsRef.current = controls;
        setCameraStatus('active');

        try {
          const stream = videoRef.current?.srcObject as MediaStream | null;
          const track = stream?.getVideoTracks?.()[0];
          const caps = (track?.getCapabilities?.() as any) || {};
          if (sessionSeqRef.current === mySessionSeq) {
            setTorchSupported(Boolean(caps?.torch));
          }
        } catch {
          setTorchSupported(false);
        }

        try {
          const devices = await BrowserCodeReader.listVideoInputDevices();
          if (sessionSeqRef.current === mySessionSeq && devices.length > 0) {
            setVideoDevices(devices);
            if (!explicitDeviceId) {
              const rearDevice = devices.find((d) => /back|rear|environment/i.test(d.label));
              setSelectedDeviceId(rearDevice?.deviceId || devices[0].deviceId);
            } else {
              setSelectedDeviceId(explicitDeviceId);
            }
          }
        } catch {
          // Device enumeration is optional after stream started
        }
      } catch (err: any) {
        if (sessionSeqRef.current !== mySessionSeq) return;
        stopCamera();
        setCameraStatus('error');
        setCameraError(formatCameraError(err));
      }
    },
    [dispatchScannedCode, stopCamera]
  );

  // Start camera only when modal opens; strictly release tracks on close or unmount
  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      return;
    }

    const timer = setTimeout(() => {
      void startCamera();
    }, 60);

    return () => {
      clearTimeout(timer);
      stopCamera();
    };
  }, [isOpen, startCamera, stopCamera]);

  // Escape key cleanly closes & stops camera
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  const handleSwitchCamera = () => {
    if (videoDevices.length < 2) return;
    const currentIdx = videoDevices.findIndex((d) => d.deviceId === selectedDeviceId);
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % videoDevices.length : 0;
    const nextDevice = videoDevices[nextIdx];
    if (nextDevice) {
      void startCamera(nextDevice.deviceId);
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

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeBarcode(manualInput);
    if (!cleaned) return;
    setManualInput('');
    void dispatchScannedCode(cleaned, 'manual');
  };

  if (!isOpen) return null;

  const isSuccess = lastOutcome?.status === 'added' || lastOutcome?.status === 'incremented';
  const isUnknown = lastOutcome?.status === 'unknown';
  const isWarningOrError = lastOutcome?.status === 'out_of_stock' || lastOutcome?.status === 'error';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-3 sm:p-4 animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Barcode Scanner"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-950/80 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 bg-blue-100 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 rounded-xl shrink-0">
              <Camera className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white truncate">
                Barcode Scanner (POS)
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                EAN-13, EAN-8, UPC-A/E, Code 128 &amp; QR Code
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            aria-label="Close barcode scanner"
            title="Close Scanner"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          {/* Camera Preview Viewport */}
          <div className="relative w-full aspect-video sm:aspect-[16/10] max-h-[300px] bg-slate-950 rounded-2xl overflow-hidden border border-slate-800 flex items-center justify-center">
            <video
              ref={videoRef}
              muted
              playsInline
              autoPlay
              className={`w-full h-full object-cover ${cameraStatus === 'active' ? 'opacity-100' : 'opacity-20'}`}
            />

            {/* Target Framing Reticle when Active */}
            {cameraStatus === 'active' && (
              <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center p-6">
                <div
                  className={`relative w-64 sm:w-72 h-36 sm:h-40 rounded-xl transition-colors duration-200 ${
                    isSuccess
                      ? 'ring-2 ring-emerald-400 bg-emerald-500/10'
                      : isUnknown || isWarningOrError
                      ? 'ring-2 ring-amber-400 bg-amber-500/10'
                      : 'ring-1 ring-white/30'
                  }`}
                >
                  {/* Corner Brackets */}
                  <span className="absolute -top-0.5 -left-0.5 w-6 h-6 border-t-4 border-l-4 border-blue-400 rounded-tl-lg" />
                  <span className="absolute -top-0.5 -right-0.5 w-6 h-6 border-t-4 border-r-4 border-blue-400 rounded-tr-lg" />
                  <span className="absolute -bottom-0.5 -left-0.5 w-6 h-6 border-b-4 border-l-4 border-blue-400 rounded-bl-lg" />
                  <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 border-b-4 border-r-4 border-blue-400 rounded-br-lg" />

                  {/* Scan Line */}
                  {!isHoldingSameBarcode && (
                    <div className="absolute left-3 right-3 top-1/2 -translate-y-1/2 h-0.5 bg-blue-400/80 shadow-[0_0_8px_rgba(96,165,250,0.9)] animate-pulse" />
                  )}
                </div>
                <span className="mt-3 px-3 py-1 rounded-full bg-slate-950/75 text-[11px] font-semibold text-slate-200 backdrop-blur-xs">
                  {isHoldingSameBarcode
                    ? 'Barcode held — tap "Scan Next" to re-arm or point at another item'
                    : 'Align barcode inside the frame'}
                </span>
              </div>
            )}

            {/* Starting State */}
            {cameraStatus === 'starting' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-200 bg-slate-950/70 p-4 text-center">
                <RefreshCw className="w-7 h-7 animate-spin text-blue-400" />
                <span className="text-xs font-bold">Requesting camera access...</span>
                <span className="text-[11px] text-slate-400">Preferring rear camera when available</span>
              </div>
            )}

            {/* Stopped State */}
            {cameraStatus === 'stopped' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-300 bg-slate-950/85 p-4 text-center">
                <CameraOff className="w-8 h-8 text-slate-500" />
                <span className="text-xs font-bold">Camera Stopped</span>
                <span className="text-[11px] text-slate-400">Camera stream released. Click Start Camera to resume scanning.</span>
              </div>
            )}

            {/* Error / Permission Denied State */}
            {cameraStatus === 'error' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-rose-200 bg-slate-950/90 p-5 text-center">
                <AlertTriangle className="w-8 h-8 text-amber-400 shrink-0" />
                <span className="text-xs font-bold text-white">Camera Unavailable</span>
                <p className="text-[11px] text-slate-300 max-w-sm leading-relaxed">{cameraError}</p>
              </div>
            )}
          </div>

          {/* Camera Controls Bar: Start, Stop, Switch Camera, Re-arm, Close */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {cameraStatus === 'active' ? (
                <button
                  type="button"
                  onClick={() => {
                    stopCamera();
                    setCameraStatus('stopped');
                  }}
                  className="px-3.5 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-bold flex items-center gap-1.5 hover:bg-rose-100 dark:hover:bg-rose-900/60 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void startCamera(selectedDeviceId || undefined)}
                  disabled={cameraStatus === 'starting'}
                  className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-60"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>{cameraStatus === 'error' ? 'Retry Start' : 'Start'}</span>
                </button>
              )}

              {videoDevices.length > 1 && (
                <button
                  type="button"
                  onClick={handleSwitchCamera}
                  className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  title="Switch Camera"
                >
                  <SwitchCamera className="w-3.5 h-3.5" />
                  <span>Switch Camera</span>
                </button>
              )}

              {cameraStatus === 'active' && torchSupported && (
                <button
                  type="button"
                  onClick={() => void handleToggleTorch()}
                  className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors ${
                    torchEnabled
                      ? 'bg-amber-500 text-slate-950 shadow-sm'
                      : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200'
                  }`}
                  title="Toggle Flashlight"
                >
                  <Flashlight className="w-3.5 h-3.5" />
                  <span>{torchEnabled ? 'Flash On' : 'Flash'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  const next = !continuousMode;
                  setContinuousMode(next);
                  if (next) handleRearmScanner();
                }}
                className={`px-3 py-2 rounded-xl text-xs font-bold cursor-pointer border transition-colors ${
                  continuousMode
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-100 dark:bg-slate-800 border-transparent text-slate-600 dark:text-slate-300'
                }`}
                title="Toggle continuous multi-item scanning"
              >
                {continuousMode ? 'Continuous Scan: ON' : 'Single Hold'}
              </button>

              {isHoldingSameBarcode && (
                <button
                  type="button"
                  onClick={handleRearmScanner}
                  className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Scan Next / Re-arm</span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleClose}
              className="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer"
            >
              Close
            </button>
          </div>

          {/* Scan Result / Guidance Banner */}
          {lastOutcome && (
            <div
              className={`p-3.5 rounded-2xl border text-xs space-y-2 ${
                isSuccess
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                  : isUnknown
                  ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                  : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  {isSuccess ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <p className="font-extrabold">
                      {isUnknown ? 'Unknown Barcode' : lastOutcome.productName || 'Scan Status'}
                    </p>
                    <p className="text-[11px] mt-0.5">{lastOutcome.message}</p>
                    <p className="text-[10px] font-mono mt-1 opacity-85">
                      Detected Barcode: <strong>{lastOutcome.barcode}</strong>
                    </p>
                  </div>
                </div>

                {isSuccess && (
                  <button
                    type="button"
                    onClick={() => void dispatchScannedCode(lastOutcome.barcode, 'manual')}
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                    title="Add one more unit of this item"
                  >
                    <Plus className="w-3 h-3" />
                    <span>+1 Unit</span>
                  </button>
                )}
              </div>

              {isUnknown && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {onRegisterUnknownBarcode && (
                    <button
                      type="button"
                      onClick={() => {
                        const code = lastOutcome.barcode;
                        handleClose();
                        onRegisterUnknownBarcode(code);
                      }}
                      className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Register Product Manually</span>
                    </button>
                  )}
                  {onFallbackManualSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        onFallbackManualSearch();
                      }}
                      className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                    >
                      <Search className="w-3.5 h-3.5" />
                      <span>Search Catalog Manually</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* USB / Bluetooth Hardware Scanner & Manual Fallback */}
          <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
            <form onSubmit={handleManualSubmit} className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Keyboard className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={manualInput}
                  onChange={(e) => setManualInput(e.target.value)}
                  placeholder="Type barcode or scan with USB/Bluetooth scanner + Enter..."
                  className="w-full pl-8.5 pr-3 py-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
              <button
                type="submit"
                className="px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white text-xs font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <Barcode className="w-3.5 h-3.5" />
                <span>Lookup</span>
              </button>
            </form>
            {onFallbackManualSearch && (
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span>Having trouble scanning?</span>
                <button
                  type="button"
                  onClick={() => {
                    handleClose();
                    onFallbackManualSearch();
                  }}
                  className="font-bold text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                >
                  <Search className="w-3 h-3" />
                  <span>Fallback to Manual Product Search</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default BarcodeScanner;
