import { supabase, isSupabaseConfigured } from '../../lib/supabase';
import { normalizeBarcode } from '../../lib/barcodeUtils';
import {
  PhoneScannerSessionStatus,
  buildScannerPairingUrl,
  isScannerSessionExpired,
} from '../../lib/phoneScannerUtils';

export interface PosScannerPairingSession {
  sessionId: string;
  token: string;
  status: PhoneScannerSessionStatus;
  expiresAt: string;
  deviceLabel?: string;
  pairingUrl: string;
}

export interface IncomingPhoneBarcodeEvent {
  id: string;
  sessionId: string;
  barcode: string;
  createdAt: string;
}

export interface PhoneScannerPairResult {
  valid: boolean;
  status: PhoneScannerSessionStatus | 'invalid';
  expiresAt?: string;
  message: string;
}

export interface PhoneScannerSubmitResult {
  accepted: boolean;
  status: PhoneScannerSessionStatus | 'invalid' | 'unauthorized';
  barcode?: string;
  eventId?: string;
  message: string;
}

class PhoneScannerService {
  public async createPairingSession(
    branchId?: string,
    ttlMinutes: number = 15,
    customBaseUrl?: string
  ): Promise<{ success: boolean; session?: PosScannerPairingSession; error?: string }> {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        error: 'Phone Scanner requires an active online Supabase connection.',
      };
    }

    try {
      const { data, error } = await supabase.rpc('create_pos_scanner_session', {
        p_branch_id: branchId || null,
        p_ttl_minutes: ttlMinutes,
      });

      if (error || !data?.session_id || !data?.token) {
        return {
          success: false,
          error: error?.message || 'Unable to generate temporary pairing session.',
        };
      }

      const envPublicUrl = (import.meta as any)?.env?.VITE_PUBLIC_APP_URL;
      const pairingUrl = buildScannerPairingUrl(data.session_id, data.token, {
        envPublicUrl,
        customBaseUrl,
      });

      return {
        success: true,
        session: {
          sessionId: data.session_id,
          token: data.token,
          status: (data.status || 'waiting') as PhoneScannerSessionStatus,
          expiresAt: data.expires_at,
          pairingUrl,
        },
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Failed to create phone pairing session.',
      };
    }
  }

  public async disconnectPairingSession(
    sessionId: string,
    token?: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured() || !sessionId) {
      return { success: true };
    }
    try {
      const { error } = await supabase.rpc('disconnect_pos_scanner_session', {
        p_session_id: sessionId,
        p_token: token || null,
      });
      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Disconnect failed' };
    }
  }

  public async markBarcodeEventProcessed(eventId: string, status: 'processed' | 'ignored' = 'processed'): Promise<void> {
    if (!isSupabaseConfigured() || !eventId) return;
    try {
      await supabase
        .from('pos_scanner_events')
        .update({ status })
        .eq('id', eventId);
    } catch {
      // Non-blocking audit status update
    }
  }

  public subscribeToPairingSession(
    sessionId: string,
    expiresAt: string,
    callbacks: {
      onStatusChange: (status: PhoneScannerSessionStatus, deviceLabel?: string) => void;
      onBarcodeReceived: (event: IncomingPhoneBarcodeEvent) => void;
      onConnectionHealthChange?: (health: 'realtime' | 'polling' | 'reconnecting') => void;
    }
  ): () => void {
    const processedEventIds = new Set<string>();
    let stopped = false;
    let isRealtimeActive = false;

    const emitEvent = (row: any) => {
      if (!row?.id || processedEventIds.has(row.id)) return;
      processedEventIds.add(row.id);
      const cleanBarcode = normalizeBarcode(row.barcode || '');
      if (!cleanBarcode) return;
      callbacks.onBarcodeReceived({
        id: row.id,
        sessionId: row.session_id,
        barcode: cleanBarcode,
        createdAt: row.created_at || new Date().toISOString(),
      });
      this.markBarcodeEventProcessed(row.id, 'processed');
    };

    const channel = supabase
      .channel(`pos-scanner-${sessionId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'pos_scanner_sessions',
          filter: `id=eq.${sessionId}`,
        },
        (payload: any) => {
          if (stopped) return;
          const next = payload.new as any;
          if (next?.status) {
            callbacks.onStatusChange(next.status as PhoneScannerSessionStatus, next.device_label);
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'pos_scanner_events',
          filter: `session_id=eq.${sessionId}`,
        },
        (payload: any) => {
          if (stopped) return;
          emitEvent(payload.new);
        }
      )
      .subscribe((chanStatus: string) => {
        if (stopped) return;
        if (chanStatus === 'SUBSCRIBED') {
          isRealtimeActive = true;
          callbacks.onConnectionHealthChange?.('realtime');
        } else if (chanStatus === 'CHANNEL_ERROR' || chanStatus === 'TIMED_OUT' || chanStatus === 'CLOSED') {
          isRealtimeActive = false;
          callbacks.onConnectionHealthChange?.('reconnecting');
        }
      });

    // Hybrid polling fallback + expiry timer every 2 seconds
    const pollInterval = setInterval(async () => {
      if (stopped) return;

      if (isScannerSessionExpired(expiresAt)) {
        callbacks.onStatusChange('expired');
        clearInterval(pollInterval);
        return;
      }

      try {
        const [{ data: sessRow }, { data: pendingEvents }] = await Promise.all([
          supabase
            .from('pos_scanner_sessions')
            .select('status, device_label, expires_at')
            .eq('id', sessionId)
            .maybeSingle(),
          supabase
            .from('pos_scanner_events')
            .select('id, session_id, barcode, created_at, status')
            .eq('session_id', sessionId)
            .eq('status', 'pending')
            .order('created_at', { ascending: true }),
        ]);

        if (!isRealtimeActive && !stopped) {
          callbacks.onConnectionHealthChange?.('polling');
        }

        if (sessRow && !stopped) {
          if (isScannerSessionExpired(sessRow.expires_at)) {
            callbacks.onStatusChange('expired', sessRow.device_label);
          } else {
            callbacks.onStatusChange(sessRow.status as PhoneScannerSessionStatus, sessRow.device_label);
          }
        }

        if (Array.isArray(pendingEvents) && !stopped) {
          for (const ev of pendingEvents) {
            emitEvent(ev);
          }
        }
      } catch {
        // Silent transient network tolerance
      }
    }, 2000);

    return () => {
      stopped = true;
      clearInterval(pollInterval);
      try {
        supabase.removeChannel(channel);
      } catch {
        // ignore channel cleanup errors
      }
    };
  }

  // Smartphone-side RPC (only uses short-lived pairing token, never user JWT or catalog access)
  public async validateAndPairPhoneScanner(
    sessionId: string,
    token: string,
    deviceLabel?: string
  ): Promise<PhoneScannerPairResult> {
    if (!isSupabaseConfigured()) {
      return {
        valid: false,
        status: 'invalid',
        message: 'Supabase service is unavailable in this environment.',
      };
    }

    try {
      const { data, error } = await supabase.rpc('validate_and_pair_pos_scanner', {
        p_session_id: sessionId,
        p_token: token,
        p_device_label: deviceLabel || 'Smartphone Camera',
      });

      if (error) {
        return {
          valid: false,
          status: 'invalid',
          message: error.message || 'Unable to verify pairing session.',
        };
      }

      return {
        valid: Boolean(data?.valid),
        status: (data?.status || 'invalid') as PhoneScannerPairResult['status'],
        expiresAt: data?.expires_at,
        message: data?.message || (data?.valid ? 'Connected to POS' : 'Pairing failed'),
      };
    } catch (err: any) {
      return {
        valid: false,
        status: 'invalid',
        message: err?.message || 'Network error while pairing with POS.',
      };
    }
  }

  public async submitScannedBarcodeFromPhone(
    sessionId: string,
    token: string,
    rawBarcode: string
  ): Promise<PhoneScannerSubmitResult> {
    const cleanBarcode = normalizeBarcode(rawBarcode);
    if (!cleanBarcode) {
      return {
        accepted: false,
        status: 'invalid',
        message: 'Scanned barcode is empty.',
      };
    }

    try {
      const { data, error } = await supabase.rpc('submit_pos_scanner_barcode', {
        p_session_id: sessionId,
        p_token: token,
        p_barcode: cleanBarcode,
      });

      if (error) {
        return {
          accepted: false,
          status: 'invalid',
          message: error.message || 'Failed to transmit barcode.',
        };
      }

      return {
        accepted: Boolean(data?.accepted),
        status: (data?.status || 'invalid') as PhoneScannerSubmitResult['status'],
        barcode: data?.barcode || cleanBarcode,
        eventId: data?.event_id,
        message: data?.message || (data?.accepted ? `Sent barcode ${cleanBarcode}` : 'Barcode rejected'),
      };
    } catch (err: any) {
      return {
        accepted: false,
        status: 'invalid',
        message: err?.message || 'Network error transmitting barcode.',
      };
    }
  }
}

export const phoneScannerService = new PhoneScannerService();
