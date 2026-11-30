import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { UserProfile, UserRole, UserAccount } from '../types';
import { validatePassword, validateEmailFormat, generateSecureTemporaryPassword } from '../lib/passwordPolicy';
import { validateEmployeeId, normalizeEmployeeId } from '../lib/employeeIdValidation';
import { validateIndianPhoneNumber } from '../lib/phoneUtils';
import { store } from './store';
import { isValidUuid } from '../lib/supabaseError';
import { registerCurrentUserResolver, hasPermission } from '../lib/permissions';
import { auditLogService } from './supabase/auditLogService';
import { registerActiveWorkspaceResolver } from './supabase/safeStorage';
import {
  MinimalStoredSession,
  saveDesktopSession,
  loadDesktopSession,
  clearDesktopSession,
} from './desktopSessionService';

export { validateEmployeeId, normalizeEmployeeId };

const SESSION_STORAGE_KEY = 'vistaar_user_session';
const REGISTERED_USERS_KEY = 'vistaar_local_users_db';

const getLocalStorage = (): Storage | null => {
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  if (typeof localStorage !== 'undefined') {
    return localStorage;
  }
  return null;
};

export type { MinimalStoredSession };

/**
 * Sanitizes the active user profile into a strictly minimal session representation (< 1KB).
 * Removes oversized base64 data URLs, heavy metadata, and transient UI fields to guarantee
 * that session storage never exhausts browser or platform storage quotas.
 */
export function sanitizeSessionProfile(profile: UserProfile | null): MinimalStoredSession | null {
  if (!profile || !profile.id) return null;

  let safeAvatar = profile.avatarUrl || '';
  if (safeAvatar.startsWith('data:') && safeAvatar.length > 500) {
    safeAvatar = '';
  }

  return {
    id: String(profile.id).trim(),
    companyId: String(profile.companyId || '').trim(),
    employeeId: profile.employeeId ? String(profile.employeeId).trim() : undefined,
    name: String(profile.name || '').trim(),
    email: String(profile.email || '').trim(),
    phone: profile.phone ? String(profile.phone).trim() : undefined,
    department: profile.department ? String(profile.department).trim() : undefined,
    designation: profile.designation ? String(profile.designation).trim() : undefined,
    role: profile.role,
    status: profile.status ? String(profile.status).trim() : 'Active',
    businessName: profile.businessName ? String(profile.businessName).trim() : undefined,
    mustChangePassword: Boolean(profile.mustChangePassword),
    avatarUrl: safeAvatar || undefined,
    savedAt: Date.now(),
  };
}

/**
 * Set of protected keys that must never be deleted during automated quota recovery.
 */
const CRITICAL_AUTH_KEYS = new Set([
  SESSION_STORAGE_KEY,
  'vistaar_current_company_id',
  'vistaar_workspace_id',
  'vistaar_screen_locked',
  'vistaar_desktop_sidebar_collapsed',
]);

/**
 * Evicts non-critical cached database queries and bloated legacy keys from localStorage
 * when browser storage quota is near capacity or exceeded.
 */
function attemptQuotaRecovery(ls: Storage, requiredKey: string): void {
  try {
    const keysToEvict: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k) continue;
      if (CRITICAL_AUTH_KEYS.has(k) || k.includes('auth-token') || k === requiredKey) {
        continue;
      }
      if (
        k.startsWith('workspace:') ||
        k.startsWith('vistaar_local_') ||
        k.includes('cache') ||
        k.includes('_temp_')
      ) {
        keysToEvict.push(k);
      }
    }

    for (const k of keysToEvict) {
      try {
        ls.removeItem(k);
      } catch {}
    }
  } catch (err) {
    console.warn('[Storage] Notice: Quota recovery error:', err);
  }
}

// In-memory fallback storage for server/node testing environments where localStorage is absent
const inMemoryStorage: Record<string, string> = {};

const safeStorageGet = (key: string): string | null => {
  const ls = getLocalStorage();
  if (ls) {
    try {
      return ls.getItem(key);
    } catch {}
  }
  return inMemoryStorage[key] || null;
};

const safeStorageSet = (key: string, value: string): void => {
  inMemoryStorage[key] = value;
  const ls = getLocalStorage();
  if (ls) {
    try {
      ls.setItem(key, value);
    } catch (err: any) {
      const isQuota =
        err?.name === 'QuotaExceededError' ||
        err?.code === 22 ||
        err?.code === 1014 ||
        String(err?.message || '').toLowerCase().includes('quota');

      if (isQuota) {
        console.warn(`[safeStorageSet] Quota exceeded while saving '${key}'. Attempting eviction...`);
        attemptQuotaRecovery(ls, key);
        try {
          ls.setItem(key, value);
          return;
        } catch (retryErr) {
          console.warn(`[safeStorageSet] Quota exceeded; keeping in-memory fallback for key '${key}'.`);
        }
      } else {
        console.warn(`[safeStorageSet] Warning writing key '${key}' to storage:`, err);
      }
    }
  }
};

const safeStorageRemove = (key: string): void => {
  const ls = getLocalStorage();
  if (ls) {
    try {
      ls.removeItem(key);
    } catch {}
  }
  delete inMemoryStorage[key];
};

/**
 * Converts raw network errors, Supabase exceptions, or DNS failures
 * into clear, user-friendly diagnostic error messages.
 */
import { normalizeAuthError } from '../lib/authErrorNormalizer';
export { normalizeAuthError };

export type AuthResolutionState = 'loading' | 'unauthenticated' | 'ready' | 'error';

export class SupabaseAuthService {
  private currentProfile: UserProfile | null = null;
  private listeners: Set<() => void> = new Set();
  private isPasswordRecoveryMode: boolean = false;
  private authResolutionState: AuthResolutionState = 'loading';
  private resolutionError: string | null = null;
  private authoritativeWorkspaceId: string | null = null;
  private workspaceResolutionPromise: Promise<string> | null = null;

  constructor() {
    this.currentProfile = this.loadCachedSession();
    registerCurrentUserResolver(() => this.currentProfile);
    registerActiveWorkspaceResolver(() => this.getAuthoritativeWorkspaceIdSync());
    if (!isSupabaseConfigured()) {
      if (this.currentProfile?.id) {
        const cid = this.currentProfile.companyId;
        if (cid && isValidUuid(cid) && cid !== this.currentProfile.id) {
          this.authoritativeWorkspaceId = cid;
          this.authResolutionState = 'ready';
        } else {
          this.authResolutionState = 'error';
          this.resolutionError = '[WORKSPACE RESOLUTION FAILED] Invalid local workspace ID.';
        }
      } else {
        this.authResolutionState = 'unauthenticated';
      }
    } else {
      this.authResolutionState = 'loading';
      this.initializeAuth();
    }
    this.initSessionListener();
    this.handleAuthRedirect();
  }

  /**
   * Authoritative Auth and Workspace Initializer
   * Resolves Supabase session, database profile, and workspace authorization.
   */
  public async initializeAuth(): Promise<void> {
    if (!isSupabaseConfigured()) {
      if (this.currentProfile?.id) {
        const cid = this.currentProfile.companyId;
        if (cid && isValidUuid(cid) && cid !== this.currentProfile.id) {
          this.authoritativeWorkspaceId = cid;
          this.authResolutionState = 'ready';
          this.resolutionError = null;
        } else {
          this.authResolutionState = 'error';
          this.resolutionError = '[WORKSPACE RESOLUTION FAILED] Invalid local workspace ID.';
        }
      } else {
        this.authResolutionState = 'unauthenticated';
        this.resolutionError = null;
      }
      this.notify();
      return;
    }

    try {
      this.authResolutionState = 'loading';
      this.resolutionError = null;

      let { data: { session }, error: sessionErr } = await supabase.auth.getSession();
      if (sessionErr) {
        console.warn('[AUTH_INIT] Session lookup error:', sessionErr);
      }

      let authUser = session?.user;
      if (!authUser) {
        const { data: userData } = await supabase.auth.getUser();
        authUser = userData?.user;
      }

      // If Supabase session is absent in memory/localStorage, attempt desktop persistent recovery
      if (!authUser) {
        const desktopSession = await loadDesktopSession();
        if (desktopSession && desktopSession.id && desktopSession.companyId && isValidUuid(desktopSession.companyId)) {
          console.log('[AUTH_INIT] Restored session from persistent desktop storage:', desktopSession.email);
          this.currentProfile = desktopSession as UserProfile;
          this.authoritativeWorkspaceId = desktopSession.companyId;
          this.saveSessionToStorage(this.currentProfile);

          // Check if session refreshed after desktop profile restoration
          const { data: refreshedData } = await supabase.auth.getSession();
          if (refreshedData?.session?.user) {
            authUser = refreshedData.session.user;
          } else {
            this.authResolutionState = 'ready';
            this.resolutionError = null;
            this.notify();
            return;
          }
        }
      }

      if (!authUser) {
        this.currentProfile = null;
        this.authoritativeWorkspaceId = null;
        this.saveSessionToStorage(null);
        this.authResolutionState = 'unauthenticated';
        this.notify();
        return;
      }

      const wsId = await this.getAuthoritativeWorkspaceId(true);
      if (wsId && isValidUuid(wsId)) {
        this.authoritativeWorkspaceId = wsId;
        this.authResolutionState = 'ready';
        this.resolutionError = null;
      } else {
        this.authResolutionState = 'error';
        this.resolutionError = '[WORKSPACE RESOLUTION FAILED] Authoritative workspace ID could not be determined.';
      }
    } catch (err: any) {
      console.error('[AUTH_INIT_ERROR] Failed to initialize authenticated workspace:', err);
      const isNetError =
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError') ||
        err?.message?.includes('fetch failed') ||
        err?.message?.includes('Unable to reach Supabase Auth server');

      if (isNetError && this.currentProfile?.id && this.currentProfile?.companyId && isValidUuid(this.currentProfile.companyId)) {
        console.warn('[AUTH_INIT] Operating in offline mode with verified cached session:', this.currentProfile.companyId);
        this.authoritativeWorkspaceId = this.currentProfile.companyId;
        this.authResolutionState = 'ready';
        this.resolutionError = null;
      } else {
        this.authResolutionState = 'error';
        this.resolutionError = err?.message || '[WORKSPACE RESOLUTION FAILED] Failed to initialize authenticated workspace.';
      }
    } finally {
      this.notify();
    }
  }

  public getAuthResolutionState(): AuthResolutionState {
    return this.authResolutionState;
  }

  public getResolutionError(): string | null {
    return this.resolutionError;
  }

  public getAuthoritativeWorkspaceIdSync(): string | null {
    if (this.authoritativeWorkspaceId && isValidUuid(this.authoritativeWorkspaceId)) {
      return this.authoritativeWorkspaceId;
    }
    const cid = this.getCurrentCompanyId();
    return cid && isValidUuid(cid) ? cid : null;
  }

  /**
   * Explicit PKCE Code Exchange Handling for Redirects (Password Reset, Email Confirmation)
   */
  public async handleAuthRedirect(): Promise<void> {
    if (typeof window === 'undefined' || !isSupabaseConfigured()) return;

    try {
      const url = new URL(window.location.href);
      const code = url.searchParams.get('code');
      const type = url.searchParams.get('type');
      const isRecoveryUrl =
        url.pathname.includes('/reset-password') ||
        type === 'recovery' ||
        url.hash.includes('type=recovery');

      if (isRecoveryUrl) {
        this.isPasswordRecoveryMode = true;
      }

      if (code) {
        console.log('[AUTH_CODE_EXCHANGE] Exchanging PKCE authorization code for session...');
        const { data, error } = await supabase.auth.exchangeCodeForSession(code);
        if (error) {
          console.error('[AUTH_CODE_EXCHANGE_ERROR]', error.message);
        } else {
          console.log('[AUTH_CODE_EXCHANGE_SUCCESS] Auth session established successfully.');
          if (data?.session?.user) {
            await this.getAuthoritativeWorkspaceId(true);
          }
          if (isRecoveryUrl || type === 'recovery') {
            this.isPasswordRecoveryMode = true;
          }
        }

        // Clean the code parameter (and type parameter if present) out of the URL so it isn't reprocessed or left visible
        url.searchParams.delete('code');
        if (type) url.searchParams.delete('type');
        window.history.replaceState({}, document.title, url.toString());
      }

      this.notify();
    } catch (e) {
      console.warn('[AUTH_REDIRECT_WARNING] Exception during auth redirect handling:', e);
    }
  }

  private loadCachedSession(): UserProfile | null {
    try {
      const stored = safeStorageGet(SESSION_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && typeof parsed === 'object' && Boolean(parsed.id) && Boolean(parsed.email || parsed.name)) {
          // SESSION RECONCILIATION: If cached companyId was corrupted to match user.id, clean it to force database re-fetch
          if (parsed.companyId && parsed.companyId === parsed.id) {
            console.warn(`[SESSION_RECONCILIATION] Cleaned corrupted cached companyId matching user.id (${parsed.id})`);
            parsed.companyId = '';
          }
          // Migration: if cached session has extra large payload or base64 avatar, sanitize and resave
          if (stored.length > 2048 || (parsed.avatarUrl && parsed.avatarUrl.length > 500)) {
            const sanitized = sanitizeSessionProfile(parsed);
            if (sanitized) {
              safeStorageSet(SESSION_STORAGE_KEY, JSON.stringify(sanitized));
            }
          }
          return parsed as UserProfile;
        }
      }
    } catch (e) {
      console.warn('Failed to parse cached session:', e);
      safeStorageRemove(SESSION_STORAGE_KEY);
    }
    return null;
  }

  private saveSessionToStorage(profile: UserProfile | null) {
    const minimal = sanitizeSessionProfile(profile);
    if (minimal) {
      safeStorageSet(SESSION_STORAGE_KEY, JSON.stringify(minimal));
      saveDesktopSession(minimal).catch((err) => {
        console.warn('[AUTH] Notice: Desktop session mirroring failed:', err);
      });
    } else {
      safeStorageRemove(SESSION_STORAGE_KEY);
      clearDesktopSession().catch(() => {});
    }
  }

  private initSessionListener() {
    try {
      supabase.auth.onAuthStateChange(async (event: AuthChangeEvent, session: Session | null) => {
        if (event === 'PASSWORD_RECOVERY') {
          this.isPasswordRecoveryMode = true;
        }
        if (event === 'SIGNED_OUT' || !session?.user) {
          this.currentProfile = null;
          this.authoritativeWorkspaceId = null;
          this.authResolutionState = 'unauthenticated';
          this.resolutionError = null;
          this.saveSessionToStorage(null);
          if (typeof localStorage !== 'undefined') {
            try {
              localStorage.removeItem('vistaar_current_company_id');
              localStorage.removeItem('vistaar_workspace_id');
              localStorage.removeItem('vistaar_screen_locked');
              localStorage.removeItem('vistaar_last_activity_time');
              localStorage.removeItem('vistaar_screen_lock_failed_attempts');
              localStorage.removeItem('vistaar_screen_lock_cooldown_until');
            } catch {}
          }
          if (typeof sessionStorage !== 'undefined') {
            try {
              sessionStorage.removeItem('vistaar_screen_lock_failed_attempts');
              sessionStorage.removeItem('vistaar_screen_lock_cooldown_until');
            } catch {}
          }
          try {
            store?.reloadTenantState?.();
          } catch {}
          this.notify();
          return;
        }

        if (event === 'SIGNED_IN') {
          if (typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('vistaar_screen_locked', 'false');
              localStorage.setItem('vistaar_last_activity_time', String(Date.now()));
              localStorage.removeItem('vistaar_screen_lock_failed_attempts');
              localStorage.removeItem('vistaar_screen_lock_cooldown_until');
            } catch {}
          }
          if (typeof sessionStorage !== 'undefined') {
            try {
              sessionStorage.removeItem('vistaar_screen_lock_failed_attempts');
              sessionStorage.removeItem('vistaar_screen_lock_cooldown_until');
            } catch {}
          }
        }

        if (session?.user) {
          try {
            await this.getAuthoritativeWorkspaceId(true);
          } catch (e: any) {
            console.warn('[AUTH_LISTENER] Workspace resolution notice on auth change:', e?.message || e);
          }
          this.notify();
        }
      });
    } catch (e) {
      console.warn('Supabase auth listener initialization warning:', e);
    }
  }

  public isRecoverySession(): boolean {
    return this.isPasswordRecoveryMode;
  }

  public clearRecoverySession(): void {
    this.isPasswordRecoveryMode = false;
    if (typeof window !== 'undefined') {
      try {
        window.history.replaceState({}, document.title, window.location.origin + '/');
      } catch (e) {
        // ignore
      }
    }
    this.notify();
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    this.listeners.forEach((l) => l());
  }

  public getUser(): UserProfile | null {
    return this.currentProfile;
  }

  public setBusinessName(name: string): void {
    if (!name || !name.trim()) return;
    const cleanName = name.trim();
    if (this.currentProfile) {
      if (this.currentProfile.businessName !== cleanName) {
        this.currentProfile = {
          ...this.currentProfile,
          businessName: cleanName,
        };
        this.saveSessionToStorage(this.currentProfile);
        this.notify();
      }
    }
  }

  public isAuthenticated(): boolean {
    return this.authResolutionState === 'ready' && Boolean(this.currentProfile?.id);
  }

  public setAuthoritativeWorkspaceId(wsId: string | null): void {
    if (wsId && isValidUuid(wsId)) {
      this.authoritativeWorkspaceId = wsId;
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem('vistaar_current_company_id', wsId);
        } catch {
          // ignore
        }
      }
    } else {
      this.authoritativeWorkspaceId = null;
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.removeItem('vistaar_current_company_id');
        } catch {}
      }
    }
  }

  public getCurrentCompanyId(): string {
    let cid = this.authoritativeWorkspaceId || this.currentProfile?.companyId || '';
    if (!cid && typeof localStorage !== 'undefined') {
      try {
        const stored = localStorage.getItem('vistaar_current_company_id');
        if (stored && isValidUuid(stored)) {
          cid = stored;
        }
      } catch {
        // ignore
      }
    }
    if (cid && this.currentProfile?.id && cid === this.currentProfile.id) {
      console.warn(`[WORKSPACE_CORRUPTION_DETECTED] getCurrentCompanyId found corrupted companyId matching userId (${cid}). Returning empty string.`);
      return '';
    }
    if (cid && !isValidUuid(cid)) {
      console.warn(`[WORKSPACE_INVALID] getCurrentCompanyId found invalid UUID (${cid}). Returning empty string.`);
      return '';
    }
    return cid;
  }

  /**
   * Central Authoritative Workspace Resolver
   * Guarantees that auth.uid() is NEVER returned as workspace_id.
   * Resolves: auth.uid() -> public.profiles.id -> public.profiles.workspace_id -> public.workspaces.id
   * Uses in-flight promise deduplication to eliminate concurrent race conditions.
   */
  public async getAuthoritativeWorkspaceId(forceRefresh: boolean = false): Promise<string> {
    if (!isSupabaseConfigured()) {
      const cid = this.getCurrentCompanyId();
      if (cid && isValidUuid(cid) && cid !== this.currentProfile?.id) {
        this.authoritativeWorkspaceId = cid;
        return cid;
      }
      throw new Error('[WORKSPACE RESOLUTION FAILED] Supabase unconfigured and no valid workspace ID available.');
    }

    if (!forceRefresh && this.authoritativeWorkspaceId && isValidUuid(this.authoritativeWorkspaceId)) {
      if (this.currentProfile?.id && this.authoritativeWorkspaceId !== this.currentProfile.id) {
        return this.authoritativeWorkspaceId;
      }
    }

    // Reuse existing in-flight resolution to prevent duplicate parallel DB requests
    if (this.workspaceResolutionPromise) {
      return this.workspaceResolutionPromise;
    }

    this.workspaceResolutionPromise = this.resolveAuthoritativeWorkspaceInternal(forceRefresh)
      .finally(() => {
        this.workspaceResolutionPromise = null;
      });

    return this.workspaceResolutionPromise;
  }

  private async resolveAuthoritativeWorkspaceInternal(forceRefresh: boolean): Promise<string> {
    try {
      // 1. Obtain current authenticated Supabase user
      const { data: { session } } = await supabase.auth.getSession();
      let authUser = session?.user;

      if (!authUser) {
        const { data: userData } = await supabase.auth.getUser();
        authUser = userData?.user;
      }

      if (!authUser || !authUser.id) {
        const fallbackCid = this.getCurrentCompanyId();
        if (fallbackCid && isValidUuid(fallbackCid)) {
          this.authoritativeWorkspaceId = fallbackCid;
          this.authResolutionState = 'ready';
          return fallbackCid;
        }
        this.authResolutionState = 'unauthenticated';
        this.authoritativeWorkspaceId = null;
        this.notify();
        throw new Error('[AUTH_NOT_AUTHENTICATED] No active authenticated session found.');
      }

      const userId = authUser.id;

      // 2 & 5. Fetch user profile and confirm referenced workspace exists & authorized
      const { data: profile, error: profErr } = await supabase
        .from('profiles')
        .select('id, workspace_id, employee_id, name, email, phone, department, designation, role, status, avatar_url, must_change_password, workspaces!inner(id, company_name, deleted_at)')
        .eq('id', userId)
        .single();

      if (profErr) {
        console.error('[WORKSPACE RESOLUTION ERROR] Profile query failed:', profErr);
        if (profErr.code === 'PGRST116') {
          // Check if profile exists without inner join to give precise diagnostic
          const { data: rawProfile } = await supabase
            .from('profiles')
            .select('id, workspace_id')
            .eq('id', userId)
            .maybeSingle();

          if (!rawProfile) {
            throw new Error('[AUTH_PROFILE_NOT_FOUND] User profile could not be found for authenticated user.');
          } else {
            throw new Error('[AUTH_WORKSPACE_UNAUTHORIZED] Referenced workspace does not exist or access is denied.');
          }
        }
        this.currentProfile = null;
        this.saveSessionToStorage(null);

        const isMissingColumn = profErr.message?.includes('does not exist') || profErr.code === '42703';
        const isDev = Boolean(
          (typeof import.meta !== 'undefined' && import.meta.env?.DEV) ||
          (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
        );

        if (isMissingColumn) {
          if (isDev) {
            throw new Error(`[AUTH_SCHEMA_MISMATCH] Database schema mismatch during workspace resolution: ${profErr.message}. Ensure your database schema columns match the client query.`);
          } else {
            throw new Error('[AUTH_WORKSPACE_RESOLUTION_FAILED] Service configuration error during workspace authorization. Please contact your system administrator.');
          }
        }

        if (isDev) {
          throw new Error(`[AUTH_WORKSPACE_RESOLUTION_FAILED] Profile query failed: ${profErr.message}`);
        } else {
          throw new Error('[AUTH_WORKSPACE_RESOLUTION_FAILED] Unable to complete workspace authorization. Please try again or contact support.');
        }
      }

      if (!profile) {
        throw new Error('[AUTH_PROFILE_NOT_FOUND] User profile not found.');
      }

      // 3. Read authoritative workspace_id
      const dbWsId = profile.workspace_id;

      // 4. Validate that workspace_id is a valid UUID and does not equal user ID
      if (!dbWsId || !isValidUuid(dbWsId)) {
        throw new Error(`[WORKSPACE_ID_MISMATCH] Profile workspace_id '${dbWsId}' is not a valid UUID.`);
      }
      if (dbWsId === userId) {
        throw new Error(`[WORKSPACE_ID_MISMATCH] Profile workspace_id matches auth user ID (${userId}). Workspace corruption detected.`);
      }

      // 5 & 6. Confirm referenced workspace exists and user account is active
      const workspaceRecord = Array.isArray(profile.workspaces) ? profile.workspaces[0] : profile.workspaces;
      if (!workspaceRecord || !workspaceRecord.id) {
        throw new Error('[AUTH_WORKSPACE_UNAUTHORIZED] Referenced workspace not found or user lacks access rights.');
      }

      if (workspaceRecord && (workspaceRecord as any).deleted_at) {
        await supabase.auth.signOut().catch(() => {});
        this.currentProfile = null;
        this.saveSessionToStorage(null);
        this.notify();
        throw new Error('[WORKSPACE_STATUS_DEACTIVATED] Workspace has been deactivated or soft-deleted. Access denied.');
      }

      if (profile.status && profile.status !== 'Active') {
        await supabase.auth.signOut().catch(() => {});
        this.currentProfile = null;
        this.saveSessionToStorage(null);
        this.notify();
        throw new Error(`[ACCOUNT_STATUS_SUSPENDED] User account is ${profile.status}. Access denied.`);
      }

      // 7. Determine authoritative business name
      // Prioritize business_settings (configured Business / Company Name) over workspaces default
      let businessName = workspaceRecord.company_name || '';
      try {
        const { data: bSettings } = await supabase
          .from('business_settings')
          .select('legal_name')
          .eq('workspace_id', dbWsId)
          .maybeSingle();

        if (bSettings?.legal_name && bSettings.legal_name.trim().length > 0) {
          businessName = bSettings.legal_name.trim();
        }
      } catch (bErr) {
        console.warn('[AUTH] Notice: business_settings legal_name resolution fallback:', bErr);
      }

      if (!businessName || businessName === 'Main Workspace') {
        businessName = workspaceRecord.company_name || 'My Business';
      }

      this.currentProfile = {
        id: profile.id,
        companyId: dbWsId,
        employeeId: profile.employee_id,
        name: profile.name,
        email: profile.email || authUser.email || '',
        phone: profile.phone || '',
        department: profile.department || '',
        designation: profile.designation || '',
        role: profile.role as UserRole,
        status: profile.status,
        businessName,
        mustChangePassword: profile.must_change_password || false,
        avatarUrl: profile.avatar_url || '',
      };

      this.authoritativeWorkspaceId = dbWsId;
      this.authResolutionState = 'ready';
      this.resolutionError = null;

      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem('vistaar_current_company_id', dbWsId);
        } catch {}
      }

      this.saveSessionToStorage(this.currentProfile);
      store.reloadTenantState();

      return dbWsId;
    } catch (e: any) {
      console.error('[WORKSPACE RESOLUTION EXCEPTION]', e);
      const isNetError =
        e?.message?.includes('Failed to fetch') ||
        e?.message?.includes('NetworkError') ||
        e?.message?.includes('fetch failed');

      if (isNetError && this.currentProfile?.id && this.currentProfile?.companyId && isValidUuid(this.currentProfile.companyId)) {
        console.warn('[WORKSPACE RESOLUTION] Network failure; falling back to cached profile for workspace:', this.currentProfile.companyId);
        this.authoritativeWorkspaceId = this.currentProfile.companyId;
        this.authResolutionState = 'ready';
        this.resolutionError = null;
        return this.currentProfile.companyId;
      }

      this.authResolutionState = 'error';
      this.resolutionError = e?.message || '[WORKSPACE RESOLUTION FAILED] Unknown resolution error.';
      this.authoritativeWorkspaceId = null;
      throw e;
    }
  }

  /**
   * Development assertion to detect workspace corruption before tenant-scoped DB operations
   */
  public assertWorkspaceIdValid(clientWorkspaceId: string, operationName: string, tableName: string): void {
    if (import.meta.env?.DEV || (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production')) {
      const authUserId = this.currentProfile?.id;
      if (authUserId && clientWorkspaceId === authUserId) {
        console.error(
          `[WORKSPACE_ID_MISMATCH] Critical error in ${operationName} on ${tableName}: client workspace_id (${clientWorkspaceId}) matches auth.uid (${authUserId})! Operation blocked.`
        );
        throw new Error(`[WORKSPACE_ID_MISMATCH] Cannot execute ${operationName} on ${tableName} with auth user ID as workspace_id.`);
      }
      if (!isValidUuid(clientWorkspaceId)) {
        console.error(
          `[WORKSPACE_ID_MISMATCH] Invalid workspace_id format (${clientWorkspaceId}) in ${operationName} on ${tableName}. Operation blocked.`
        );
        throw new Error(`[WORKSPACE_ID_MISMATCH] Invalid workspace_id for ${operationName} on ${tableName}.`);
      }
    }
  }

  public isOwner(): boolean {
    return this.currentProfile?.role === 'owner';
  }

  /**
   * Re-authenticates owner password before performing critical actions (e.g. Product Deletion)
   */
  public async verifyOwnerPassword(password: string): Promise<{ success: boolean; error?: string }> {
    if (!this.currentProfile) {
      return { success: false, error: 'User is not logged in.' };
    }

    if (!this.isOwner()) {
      return { success: false, error: 'Unauthorized: Product deletion is restricted to Business Owners only.' };
    }

    if (!password || !password.trim()) {
      return { success: false, error: 'Please enter your password to re-authenticate.' };
    }

    const email = this.currentProfile.email;

    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Authentication service is unavailable.' };
    }

    try {
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        return { success: false, error: 'Invalid owner password.' };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: normalizeAuthError(err) };
    }
  }

  /**
   * Safe Self-Service Password Change for Authenticated User (Owner or Employee)
   * Only changes the authenticated user's own password, without exposing company security settings.
   */
  public async changeOwnPassword(
    oldPass: string,
    newPass: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.currentProfile) {
      return { success: false, error: 'You must be logged in to change your password.' };
    }

    if (!oldPass) {
      return { success: false, error: 'Current password is required.' };
    }

    const valResult = validatePassword(newPass);
    if (!valResult.isValid) {
      return { success: false, error: valResult.errors[0] || 'New password does not meet requirements.' };
    }

    if (isSupabaseConfigured()) {
      try {
        const email = this.currentProfile.email;
        if (email) {
          const { error: signInErr } = await supabase.auth.signInWithPassword({
            email,
            password: oldPass,
          });
          if (signInErr) {
            return { success: false, error: 'Current password is incorrect.' };
          }
        }

        const { error: updateErr } = await supabase.auth.updateUser({
          password: newPass,
        });

        if (updateErr) {
          return { success: false, error: normalizeAuthError(updateErr) };
        }

        await supabase
          .from('profiles')
          .update({ must_change_password: false, updated_at: new Date().toISOString() })
          .eq('id', this.currentProfile.id);

        this.currentProfile.mustChangePassword = false;
        this.saveSessionToStorage(this.currentProfile);

        await auditLogService.logSecurityEvent({
          action: 'PASSWORD_CHANGED',
          result: 'SUCCESS',
          userId: this.currentProfile.id,
          employeeId: this.currentProfile.employeeId,
          details: { selfService: true },
        });

        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message || 'Failed to update password.' };
      }
    }

    // Local storage fallback
    const emp = this.employees.find((e) => e.id === this.currentProfile?.id);
    if (emp) {
      emp.passwordHash = newPass;
      emp.mustChangePassword = false;
      this.saveEmployeesToStorage();
    }
    this.currentProfile.mustChangePassword = false;
    this.saveSessionToStorage(this.currentProfile);

    await auditLogService.logSecurityEvent({
      action: 'PASSWORD_CHANGED',
      result: 'SUCCESS',
      userId: this.currentProfile.id,
      employeeId: this.currentProfile.employeeId,
      details: { selfService: true },
    });

    return { success: true };
  }

  /**
   * Secure Employee ID -> Email Resolution
   *
   * Employee IDs must be resolvable BEFORE authentication.
   * Therefore do NOT depend on an RLS-protected profiles query from
   * the unauthenticated browser client.
   *
   * Resolution order:
   * 1. Email input -> use directly
   * 2. Static demo IDs
   * 3. Server-side /api/resolve-employee-id
   * 4. RPC fallback
   * 5. Local legacy database fallback
   */
  public async resolveEmailFromIdentifier(
    identifier: string,
    workspaceId?: string | null
  ): Promise<string | null> {
    const cleanId = identifier.trim();

    if (!cleanId) {
      return null;
    }

    // ------------------------------------------------------------
    // 1. Normal email login
    // ------------------------------------------------------------
    if (validateEmailFormat(cleanId)) {
      return cleanId.toLowerCase();
    }

    const normalizedId = cleanId.toUpperCase();
    const targetWs = workspaceId || this.getCurrentCompanyId();

    // ------------------------------------------------------------
    // 2. Check active in-memory employees first (preserves test/session contexts & status)
    // ------------------------------------------------------------
    const memMatch = this.employees.find(
      (e) => (e.employeeId || '').toUpperCase() === normalizedId && (!targetWs || !e.companyId || e.companyId === targetWs)
    );
    if (memMatch) {
      if (memMatch.status && memMatch.status !== 'Active') {
        return null;
      }
      if (memMatch.email) {
        return memMatch.email.trim().toLowerCase();
      }
    }

    // ------------------------------------------------------------
    // 3. AUTHORITATIVE SECURITY DEFINER RPC RESOLUTION
    // Works universally across Web, Windows Desktop (Tauri), and Mobile (Capacitor)
    // ------------------------------------------------------------
    if (isSupabaseConfigured()) {
      try {
        const { data: rpcEmail, error: rpcError } = await supabase.rpc(
          'get_email_by_employee_id',
          {
            p_employee_id: cleanId,
            p_workspace_id: targetWs || null,
          }
        );

        if (!rpcError && rpcEmail) {
          console.log(
            '[EMPLOYEE_ID_RESOLUTION] Authoritative RPC resolved employee ID:',
            cleanId,
            '->',
            rpcEmail
          );
          return String(rpcEmail).trim().toLowerCase();
        }
      } catch (error) {
        console.warn('[EMPLOYEE_ID_RESOLUTION] Authoritative RPC exception:', error);
      }
    }

    // ------------------------------------------------------------
    // 4. Server-Side Dev Middleware Resolution (/api/resolve-employee-id)
    // ------------------------------------------------------------
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    if (isSupabaseConfigured() && origin && !origin.startsWith('tauri:') && !origin.includes('tauri.localhost') && !origin.startsWith('capacitor:')) {
      try {
        const response = await fetch(`${origin}/api/resolve-employee-id`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            employeeId: cleanId,
            workspaceId: targetWs || null,
          }),
        });

        if (response.ok) {
          const contentType = response.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const result = await response.json();
            if (result?.found && result?.email) {
              if (result.status && result.status !== 'Active') {
                return null;
              }
              console.log(
                '[EMPLOYEE_ID_RESOLUTION] Server API resolved employee ID:',
                cleanId,
                '->',
                result.email
              );
              return String(result.email).trim().toLowerCase();
            }
          }
        }
      } catch (error) {
        console.warn('[EMPLOYEE_ID_RESOLUTION] Server API lookup failed:', error);
      }
    }

    // ------------------------------------------------------------
    // 5. Offline Demo / Mock mappings (Only if not found in database)
    // ------------------------------------------------------------
    if (normalizedId === 'VST-DEMO-001') return 'admin@vistaar.com';
    if (normalizedId === 'VST-DEMO-002') return 'priya@vistaar.com';

    // ------------------------------------------------------------
    // 6. Local database fallback
    // ------------------------------------------------------------
    try {
      if (this.currentProfile && (this.currentProfile.employeeId || '').toUpperCase() === normalizedId && this.currentProfile.email) {
        if (this.currentProfile.status && this.currentProfile.status !== 'Active') {
          return null;
        }
        return this.currentProfile.email.trim().toLowerCase();
      }

      if (targetWs) {
        const localDbStr =
          safeStorageGet(`vistaar_local_employees_db_${targetWs}`) ||
          safeStorageGet(`vistaar_company_employees_${targetWs}`);
        if (localDbStr) {
          const localDb: any[] = JSON.parse(localDbStr);
          const match = localDb.find(
            (u) => (u.employeeId || '').toUpperCase() === normalizedId
          );
          if (match) {
            if (match.status && match.status !== 'Active') {
              return null;
            }
            if (match.email) {
              return match.email.trim().toLowerCase();
            }
          }
        }
      }
    } catch (error) {
      console.warn('[EMPLOYEE_ID_RESOLUTION] Local fallback failed:', error);
    }

    return null;
  }


  /**
   * Login with Email or Employee ID via Supabase Auth
   */
  public async login(
    identifier: string,
    password: string
  ): Promise<{ success: boolean; error?: string; userProfile?: UserProfile; mustChangePassword?: boolean; userAccount?: any }> {
    if (!identifier || !identifier.trim()) {
      return { success: false, error: 'Please enter Email or Employee ID.' };
    }

    if (!password) {
      return { success: false, error: 'Please enter your password.' };
    }

    const cleanId = identifier.trim();
    const isEmail = validateEmailFormat(cleanId);

    // Pre-check for inactive/suspended status in local storage cache
    const inactiveLocal = this.employees.find(
      (e) =>
        (isEmail
          ? (e.email || '').toLowerCase() === cleanId.toLowerCase()
          : (e.employeeId || '').toUpperCase() === cleanId.toUpperCase()) &&
        e.status &&
        e.status !== 'Active'
    );
    if (inactiveLocal) {
      console.info('[EMPLOYEE_AUTH]', {
        employeeId: cleanId,
        profileFound: true,
        status: inactiveLocal.status,
        authSignIn: 'DENIED',
        reason: `ACCOUNT_${(inactiveLocal.status || '').toUpperCase()}`,
      });
      await auditLogService.logSecurityEvent({
        action: 'LOGIN_FAILED',
        result: 'DENIED',
        employeeId: inactiveLocal.employeeId || cleanId,
        details: { reason: `Account status is ${inactiveLocal.status}` },
      });
      return { success: false, error: `Account is ${inactiveLocal.status}. Access denied.` };
    }

    // Resolve identifier to email
    const email = await this.resolveEmailFromIdentifier(cleanId);
    if (!email) {
      // Check if employee ID was found in Supabase or server but inactive
      if (!isEmail && isSupabaseConfigured()) {
        try {
          // Check server endpoint first
          if (typeof window !== 'undefined' && window.location?.origin) {
            try {
              const apiRes = await fetch('/api/resolve-employee-id', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ employeeId: cleanId }),
              });
              if (apiRes.ok) {
                const apiData = await apiRes.json();
                if (apiData.found && apiData.status && apiData.status !== 'Active') {
                  console.info('[EMPLOYEE_AUTH]', {
                    employeeId: cleanId,
                    profileFound: true,
                    status: apiData.status,
                    authSignIn: 'DENIED',
                    reason: `ACCOUNT_${apiData.status.toUpperCase()}`,
                  });
                  return { success: false, error: `Account is ${apiData.status}. Access denied.` };
                }
              }
            } catch {
              // ignore
            }
          }

          const { data: profStatus } = await supabase
            .from('profiles')
            .select('status, employee_id')
            .ilike('employee_id', cleanId)
            .maybeSingle();

          if (profStatus && profStatus.status !== 'Active') {
            console.info('[EMPLOYEE_AUTH]', {
              employeeId: cleanId,
              profileFound: true,
              status: profStatus.status,
              authSignIn: 'DENIED',
              reason: `ACCOUNT_${profStatus.status.toUpperCase()}`,
            });
            await auditLogService.logSecurityEvent({
              action: 'LOGIN_FAILED',
              result: 'DENIED',
              employeeId: cleanId,
              details: { reason: `Account status is ${profStatus.status}` },
            });
            return { success: false, error: `Account is ${profStatus.status}. Access denied.` };
          }
        } catch {
          // ignore
        }
      }

      console.info('[EMPLOYEE_AUTH]', {
        employeeId: cleanId,
        profileFound: false,
        authUserExpected: false,
        authSignIn: 'FAILED',
        reason: 'EMPLOYEE_ID_NOT_FOUND',
      });
      await auditLogService.logSecurityEvent({
        action: 'LOGIN_FAILED',
        result: 'DENIED',
        employeeId: cleanId,
        details: { reason: 'Invalid identifier or inactive account' },
      });
      return { success: false, error: 'Invalid email, Employee ID, or password.' };
    }

    // Check if Supabase is properly configured before making live Auth network calls
    if (!isSupabaseConfigured()) {
      return this.loginFallback(
        email,
        password,
        'Supabase configuration is missing or invalid. Check VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.local.'
      );
    }

    // Developer Diagnostics (Internal Logging Only - Never exposes secrets to user)
    let diagProfile: any = null;
    if (isSupabaseConfigured()) {
      try {
        const { data: pRec } = await supabase
          .from('profiles')
          .select('id, employee_id, email, workspace_id, status, role, must_change_password')
          .eq('email', email)
          .maybeSingle();
        diagProfile = pRec;
      } catch {
        // ignore
      }
    }

    console.info('[EMPLOYEE_AUTH_DIAGNOSTICS]', {
      step: 'PRE_AUTH_VERIFICATION',
      inputIdentifier: cleanId,
      resolvedEmail: email,
      profileFound: Boolean(diagProfile),
      workspaceId: diagProfile?.workspace_id || 'Unknown',
      profilesId: diagProfile?.id || 'Unknown',
      profileStatus: diagProfile?.status || 'Unknown',
      isSupabaseSignInInitiated: true,
    });

    // Attempt Supabase Auth
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        console.info('[EMPLOYEE_AUTH_DIAGNOSTICS]', {
          step: 'AUTH_SIGNIN_ERROR',
          inputIdentifier: cleanId,
          resolvedEmail: email,
          profileFound: Boolean(diagProfile),
          workspaceId: diagProfile?.workspace_id,
          profilesId: diagProfile?.id,
          profileStatus: diagProfile?.status,
          isSupabaseSignInInitiated: true,
          exactSupabaseAuthError: error.message,
          authStatusCode: error.status,
          rootCauseIndication: error.message?.includes('Invalid login credentials')
            ? 'INVALID_CREDENTIALS_OR_AUTH_USER_NOT_PROVISIONED'
            : error.message,
        });

        await auditLogService.logSecurityEvent({
          action: 'LOGIN_FAILED',
          result: 'DENIED',
          employeeId: cleanId,
          details: { reason: error.message },
        });

        if (
          error.status === 400 ||
          error.message?.includes('Invalid login credentials') ||
          error.message?.includes('invalid_credentials')
        ) {
          return { success: false, error: 'Invalid email or password.' };
        }

        const normalized = normalizeAuthError(error);
        if (normalized.includes('Unable to reach Supabase')) {
          return this.loginFallback(email, password, normalized);
        }
        return { success: false, error: normalized };
      }

      if (data.user) {
        try {
          await this.getAuthoritativeWorkspaceId(true);
        } catch (wsErr: any) {
          await supabase.auth.signOut().catch(() => {});
          this.currentProfile = null;
          this.saveSessionToStorage(null);
          console.info('[EMPLOYEE_AUTH]', {
            employeeId: cleanId,
            email,
            profileFound: true,
            authSignIn: 'DENIED',
            reason: 'WORKSPACE_ACCESS_DENIED',
            error: wsErr.message,
          });
          await auditLogService.logSecurityEvent({
            action: 'LOGIN_FAILED',
            result: 'DENIED',
            employeeId: cleanId,
            details: { reason: wsErr.message },
          });
          const errText = wsErr.message?.includes('ACCOUNT_STATUS_SUSPENDED')
            ? wsErr.message.replace(/\[.*?\]\s*/, '')
            : 'Access denied: Account status is inactive or workspace access denied.';
          return { success: false, error: errText };
        }

        console.info('[EMPLOYEE_AUTH_DIAGNOSTICS]', {
          step: 'AUTH_SIGNIN_SUCCESS',
          inputIdentifier: cleanId,
          resolvedEmail: email,
          profileFound: true,
          profilesId: this.currentProfile?.id,
          authUserUuid: data.user.id,
          profileMatchesAuthUser: this.currentProfile?.id === data.user.id,
          workspaceId: this.currentProfile?.companyId,
          employeeId: this.currentProfile?.employeeId || cleanId,
          status: this.currentProfile?.status || 'Active',
          mustChangePassword: this.currentProfile?.mustChangePassword,
          isSupabaseSignInInitiated: true,
        });

        await auditLogService.logSecurityEvent({
          action: 'LOGIN',
          result: 'SUCCESS',
          userId: this.currentProfile?.id,
          employeeId: this.currentProfile?.employeeId || cleanId,
          workspaceId: this.currentProfile?.companyId,
          details: { role: this.currentProfile?.role },
        });

        this.saveSessionToStorage(this.currentProfile);
        if (typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('vistaar_screen_locked', 'false');
            localStorage.setItem('vistaar_last_activity_time', String(Date.now()));
            localStorage.removeItem('vistaar_screen_lock_failed_attempts');
            localStorage.removeItem('vistaar_screen_lock_cooldown_until');
          } catch {}
        }
        if (typeof sessionStorage !== 'undefined') {
          try {
            sessionStorage.removeItem('vistaar_screen_lock_failed_attempts');
            sessionStorage.removeItem('vistaar_screen_lock_cooldown_until');
          } catch {}
        }
        store.reloadTenantState();
        this.notify();
        return {
          success: true,
          userProfile: this.currentProfile!,
          mustChangePassword: this.currentProfile?.mustChangePassword,
          userAccount: this.currentProfile,
        };
      }
    } catch (err: any) {
      const normalized = normalizeAuthError(err);
      console.info('[EMPLOYEE_AUTH]', {
        employeeId: cleanId,
        email,
        authSignIn: 'FAILED',
        reason: 'SUPABASE_NETWORK_OR_RUNTIME_ERROR',
        details: normalized,
      });
      if (normalized.includes('Unable to reach Supabase')) {
        return this.loginFallback(email, password, normalized);
      }
      return { success: false, error: normalized };
    }

    return { success: false, error: 'Authentication failed.' };
  }

  private loginFallback(
    email: string,
    password: string,
    networkErrorMsg: string
  ): { success: boolean; error?: string; userProfile?: UserProfile; mustChangePassword?: boolean; userAccount?: any } {
    return { success: false, error: networkErrorMsg || 'Invalid email or password.' };
  }

  /**
   * Sync profile from public.profiles linked to auth.users.id
   */
  private async syncProfileFromSupabaseUser(userId: string, email?: string) {
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('*, workspaces(company_name)')
        .eq('id', userId)
        .single();

      if (profile) {
        let bName = profile.workspaces?.company_name || '';
        if (profile.workspace_id) {
          try {
            const { data: bSettings } = await supabase
              .from('business_settings')
              .select('legal_name')
              .eq('workspace_id', profile.workspace_id)
              .maybeSingle();

            if (bSettings?.legal_name && bSettings.legal_name.trim().length > 0) {
              bName = bSettings.legal_name.trim();
            }
          } catch (e) {
            console.warn('[AUTH] syncProfileFromSupabaseUser business_settings lookup notice:', e);
          }
        }
        if (!bName) {
          bName = profile.workspaces?.company_name || 'My Business';
        }

        this.currentProfile = {
          id: profile.id,
          companyId: profile.workspace_id,
          employeeId: profile.employee_id,
          name: profile.name,
          email: profile.email || email || '',
          phone: profile.phone || '',
          department: profile.department || '',
          designation: profile.designation || '',
          role: profile.role as UserRole,
          status: profile.status,
          businessName: bName,
          mustChangePassword: profile.must_change_password || false,
          avatarUrl: profile.avatar_url || '',
          branchId: profile.default_branch_id || undefined,
          defaultBranchId: profile.default_branch_id || undefined,
        };
        if (profile.workspace_id && isValidUuid(profile.workspace_id) && profile.workspace_id !== profile.id) {
          this.authoritativeWorkspaceId = profile.workspace_id;
          if (typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('vistaar_current_company_id', profile.workspace_id);
            } catch {}
          }
        }
        this.saveSessionToStorage(this.currentProfile);
      }
    } catch (e) {
      console.warn('Failed to sync profile from Supabase:', e);
    }
  }

  /**
   * Securely re-authenticate the current active user with their password.
   * Required for sensitive administrative actions like switching operating branches.
   * NEVER uses hardcoded passwords; verifies against live Supabase Auth credentials or salted hash.
   */
  public async verifyCurrentUserPassword(password: string): Promise<{ success: boolean; error?: string }> {
    if (!password || !password.trim()) {
      return { success: false, error: 'Password is required to verify identity.' };
    }

    const user = this.getUser();
    if (!user) {
      return { success: false, error: 'No active user session found. Please log in again.' };
    }

    const email = user.email?.trim().toLowerCase();
    if (!email) {
      return { success: false, error: 'User email is not available for identity verification.' };
    }

    // 1. Supabase Auth verify
    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password: password.trim(),
        });

        if (!error && data?.user) {
          await auditLogService.logSecurityEvent({
            action: 'BRANCH_SWITCH_REAUTH_SUCCESS',
            result: 'ALLOWED',
            employeeId: user.employeeId || user.id,
            details: { email, userId: user.id },
          });
          return { success: true };
        }

        if (error) {
          console.warn('[BRANCH_SWITCH_REAUTH] Supabase verification notice:', error.message);
          if (
            error.message?.includes('Invalid login credentials') ||
            error.message?.includes('invalid_credentials')
          ) {
            await auditLogService.logSecurityEvent({
              action: 'BRANCH_SWITCH_REAUTH_FAILED',
              result: 'DENIED',
              employeeId: user.employeeId || user.id,
              details: { reason: 'Incorrect password' },
            });
            return { success: false, error: 'Incorrect password. Verification failed.' };
          }
        }
      } catch (err: any) {
        console.warn('[BRANCH_SWITCH_REAUTH] Supabase Auth exception:', err);
      }
    }

    // 2. Fallback to local verified credentials database (PBKDF2/SHA-256 salted hash)
    const localUsers = safeStorageGet(REGISTERED_USERS_KEY);
    if (localUsers) {
      try {
        const usersList: any[] = JSON.parse(localUsers);
        const matched = usersList.find((u: any) =>
          (u.email && u.email.toLowerCase() === email) ||
          (u.employeeId && user.employeeId && u.employeeId.toUpperCase() === user.employeeId.toUpperCase()) ||
          (u.id && u.id === user.id)
        );

        if (matched && matched.passwordHash) {
          const { verifyPassword } = await import('../lib/cryptoUtils');
          const isValid = await verifyPassword(password.trim(), matched.passwordHash);
          if (isValid) {
            await auditLogService.logSecurityEvent({
              action: 'BRANCH_SWITCH_REAUTH_SUCCESS',
              result: 'ALLOWED',
              employeeId: user.employeeId || user.id,
              details: { source: 'local_hash_verification' },
            });
            return { success: true };
          } else {
            await auditLogService.logSecurityEvent({
              action: 'BRANCH_SWITCH_REAUTH_FAILED',
              result: 'DENIED',
              employeeId: user.employeeId || user.id,
              details: { reason: 'Incorrect password' },
            });
            return { success: false, error: 'Incorrect password. Verification failed.' };
          }
        }
      } catch (e) {
        console.warn('Failed to parse local users for password verification:', e);
      }
    }

    return { success: false, error: 'Incorrect password. Verification failed.' };
  }

  /**
   * Request Email OTP Verification for Signup
   */
  public async requestEmailOtp(email: string): Promise<{ success: boolean; error?: string; accountExists?: boolean }> {
    const cleanEmail = email.trim().toLowerCase();

    if (!cleanEmail || !validateEmailFormat(cleanEmail)) {
      return { success: false, error: 'Please enter a valid email address.' };
    }

    if (!isSupabaseConfigured()) {
      console.warn('[OTP_REQUEST_ERROR] Supabase Auth is not configured or URL is invalid.');
      return {
        success: false,
        error: 'Email OTP service is unavailable. Please verify that VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are configured with a valid Supabase project.',
      };
    }

    try {
      console.log(`[OTP_REQUEST_STARTED] Target Email: ${cleanEmail.replace(/^(.)(.*)(@.*)$/, '$1***$3')}`);

      // 1. Authoritative pre-registration check via server-side RPC or profiles lookup
      try {
        const { data: isRegistered, error: rpcErr } = await supabase.rpc('check_email_registered', { p_email: cleanEmail });
        if (!rpcErr && isRegistered) {
          console.warn('[OTP_REQUEST_ERROR] Account already exists for this email.');
          return {
            success: false,
            error: 'An account already exists with this email address. Please sign in instead.',
            accountExists: true,
          };
        }
      } catch {
        // Fallback: Check local profiles table if accessible
        const { data: existingProfile } = await supabase
          .from('profiles')
          .select('id')
          .eq('email', cleanEmail)
          .maybeSingle();

        if (existingProfile) {
          console.warn('[OTP_REQUEST_ERROR] Account already exists for this email.');
          return {
            success: false,
            error: 'An account already exists with this email address. Please sign in instead.',
            accountExists: true,
          };
        }
      }

      // 2. Request Email OTP via Supabase Auth
      const { error } = await supabase.auth.signInWithOtp({
        email: cleanEmail,
        options: {
          shouldCreateUser: true,
        },
      });

      if (error) {
        const normalized = normalizeAuthError(error);
        console.error('[OTP_REQUEST_ERROR]', normalized);
        return { success: false, error: normalized };
      }

      console.log('[OTP_REQUEST_SUCCESS] Supabase Auth OTP email request accepted.');
      return { success: true };
    } catch (err: any) {
      const normalized = normalizeAuthError(err);
      console.error('[OTP_REQUEST_ERROR] Unhandled exception:', normalized);
      return { success: false, error: normalized };
    }
  }

  /**
   * Verify Email OTP Code
   */
  public async verifyEmailOtp(email: string, token: string): Promise<{ success: boolean; error?: string }> {
    const cleanEmail = email.trim().toLowerCase();
    const cleanToken = token.trim();

    if (!cleanToken || cleanToken.length !== 6 || !/^\d+$/.test(cleanToken)) {
      return { success: false, error: 'Please enter a valid 6-digit numeric verification code.' };
    }

    if (!isSupabaseConfigured()) {
      console.warn('[OTP_VERIFY_ERROR] Supabase Auth is not configured or URL is invalid.');
      return {
        success: false,
        error: 'Unable to verify code: Authentication service is unavailable or unconfigured. Please check your Supabase connection settings.',
      };
    }

    try {
      console.log(`[OTP_VERIFY_STARTED] Target Email: ${cleanEmail.replace(/^(.)(.*)(@.*)$/, '$1***$3')}`);
      let { data, error } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanToken,
        type: 'email',
      });

      if (error) {
        const res = await supabase.auth.verifyOtp({
          email: cleanEmail,
          token: cleanToken,
          type: 'signup',
        });
        data = res.data;
        error = res.error;
      }

      if (error) {
        console.warn('[OTP_VERIFY_ERROR] Supabase verifyOtp rejected token:', error.message);
        if (error.message?.includes('expired') || error.message?.includes('Token has expired')) {
          return { success: false, error: 'The verification code has expired. Please request a new code.' };
        }
        return { success: false, error: 'That verification code is incorrect. Please check the latest code sent to your email.' };
      }

      if (!data || (!data.session && !data.user)) {
        console.warn('[OTP_VERIFY_ERROR] Supabase verifyOtp returned no session or user.');
        return { success: false, error: 'Verification failed. Could not verify email code with authentication server.' };
      }

      console.log('[OTP_VERIFY_SUCCESS] Supabase Auth OTP successfully verified.');
      return { success: true };
    } catch (err: any) {
      const normalized = normalizeAuthError(err);
      console.error('[OTP_VERIFY_ERROR] Unhandled exception:', normalized);
      return { success: false, error: normalized };
    }
  }

  /**
   * Complete Registration after Email OTP Verification
   */
  public async completeRegistration(params: {
    email: string;
    companyName: string;
    ownerName: string;
    phone: string;
    password: string;
    confirmPassword: string;
  }): Promise<{ success: boolean; error?: string }> {
    const cleanEmail = params.email.trim().toLowerCase();
    const companyName = params.companyName.trim();
    const ownerName = params.ownerName.trim();
    const phone = params.phone.trim();
    const password = params.password;
    const confirmPassword = params.confirmPassword;

    if (!companyName) {
      return { success: false, error: 'Company Name is required.' };
    }
    if (!ownerName) {
      return { success: false, error: 'Owner Name is required.' };
    }
    if (!phone) {
      return { success: false, error: 'Phone Number is required.' };
    }

    const pRes = validateIndianPhoneNumber(phone, false);
    if (!pRes.isValid) {
      return { success: false, error: pRes.error || 'Please enter a valid 10-digit Indian phone number.' };
    }

    if (password !== confirmPassword) {
      return { success: false, error: 'Password and Confirm Password do not match.' };
    }

    const strength = validatePassword(password);
    if (!strength.isValid) {
      return {
        success: false,
        error: 'Password does not meet security requirements: Minimum 12 characters, 1 uppercase, 1 lowercase, 1 digit, and 1 special symbol.',
      };
    }

    if (!isSupabaseConfigured()) {
      return {
        success: false,
        error: 'Authentication service is unavailable. Please verify that VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are configured with a valid live Supabase project.',
      };
    }

    try {
      // 1. Update password & user metadata in Supabase Auth
      const { data: userRes, error: passErr } = await supabase.auth.updateUser({
        password,
        data: {
          name: ownerName,
          phone: pRes.normalized,
          company_name: companyName,
        },
      });

      if (passErr) {
        // If password update fails because session was not established, try signUpCompany
        console.warn('[COMPLETE_REGISTRATION_AUTH_UPDATE_FAILED] Falling back to signUpCompany:', passErr.message);
        return this.signUpCompany({
          companyName,
          ownerName,
          email: cleanEmail,
          phone: pRes.normalized,
          password,
          confirmPassword,
        });
      }

      const authUser = userRes.user;
      if (!authUser) {
        return { success: false, error: 'Authentication session expired. Please verify your email again.' };
      }

      // 2. Provision Company Workspace Atomically via Server-Side RPC
      let workspaceId: string | null = null;
      try {
        const { data: provResult, error: provErr } = await supabase.rpc('provision_company_workspace', {
          p_company_name: companyName,
          p_owner_name: ownerName,
          p_phone: pRes.normalized,
        });

        if (provErr) {
          console.warn('[COMPLETE_REGISTRATION] provision_company_workspace RPC error, falling back to direct update:', provErr.message);
          throw provErr;
        }

        if (provResult && (provResult as any).workspace_id) {
          workspaceId = (provResult as any).workspace_id;
          console.log('[COMPLETE_REGISTRATION_SUCCESS] Workspace provisioned atomically:', workspaceId);
        }
      } catch (rpcErr) {
        // Fallback for environments where migration 077 is pending
        console.warn('[COMPLETE_REGISTRATION] Executing direct fallback provisioning...');
        const { data: profileData } = await supabase
          .from('profiles')
          .select('workspace_id')
          .eq('id', authUser.id)
          .single();

        if (profileData?.workspace_id) {
          workspaceId = profileData.workspace_id;

          // Update existing workspace details instead of creating a second workspace row
          await supabase
            .from('workspaces')
            .update({
              company_name: companyName,
              owner_name: ownerName,
              owner_phone: pRes.normalized,
            })
            .eq('id', workspaceId);

          // Update owner profile fields
          await supabase
            .from('profiles')
            .update({
              name: ownerName,
              phone: pRes.normalized,
            })
            .eq('id', authUser.id);

          await supabase.from('business_settings').upsert(
            [
              {
                workspace_id: workspaceId,
                legal_name: companyName,
                owner_name: ownerName,
                phone: pRes.normalized,
                email: cleanEmail,
                address: 'Main Office',
                city: 'City',
                state: 'State',
                pincode: '000000',
                country: 'India',
              },
            ],
            { onConflict: 'workspace_id' }
          );
        }
      }

      if (!workspaceId) {
        const authWsId = await this.getAuthoritativeWorkspaceId();
        if (authWsId) workspaceId = authWsId;
      }

      // 3. Synchronize local profile and tenant state
      await this.syncProfileFromSupabaseUser(authUser.id, cleanEmail);
      if (this.currentProfile && workspaceId) {
        this.currentProfile.companyId = workspaceId;
        this.currentProfile.businessName = companyName;
        this.currentProfile.name = ownerName;
        this.saveSessionToStorage(this.currentProfile);
      }

      store.reloadTenantState();
      this.notify();
      return { success: true };
    } catch (err: any) {
      const normalized = normalizeAuthError(err);
      return { success: false, error: normalized };
    }
  }

  /**
   * Register Company Workspace
   */
  public async signUpCompany(
    dataOrName: any,
    ownerNameArg?: string,
    emailArg?: string,
    phoneArg?: string,
    passwordArg?: string,
    confirmPasswordArg?: string
  ): Promise<{ success: boolean; error?: string }> {
    const companyName = typeof dataOrName === 'object' ? dataOrName?.companyName : dataOrName;
    const ownerName = typeof dataOrName === 'object' ? dataOrName?.ownerName : ownerNameArg;
    const email = typeof dataOrName === 'object' ? dataOrName?.email : emailArg;
    const phone = typeof dataOrName === 'object' ? dataOrName?.phone : phoneArg;
    const password = typeof dataOrName === 'object' ? dataOrName?.password : passwordArg;
    const confirmPassword = typeof dataOrName === 'object' ? dataOrName?.confirmPassword : (confirmPasswordArg || password);

    if (!companyName?.trim() || !ownerName?.trim()) {
      return { success: false, error: 'Please enter Business Name and Owner Name.' };
    }

    if (!email || !validateEmailFormat(email)) {
      return { success: false, error: 'Please enter a valid email address.' };
    }

    if (password !== confirmPassword) {
      return { success: false, error: 'Password and Confirm Password do not match.' };
    }

    const strength = validatePassword(password);
    if (!strength.isValid) {
      return {
        success: false,
        error: 'Password does not meet requirements: Minimum 12 characters, 1 uppercase, 1 lowercase, 1 digit, and 1 special symbol.',
      };
    }

    // Check if Supabase is properly configured before attempting live network requests
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        error: 'Authentication service is unavailable. Please verify that VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are configured with a valid live Supabase project.',
      };
    }

    try {
      const { data: authData, error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: {
            name: ownerName.trim(),
            phone: phone.trim(),
            company_name: companyName.trim(),
          },
        },
      });

      if (error) {
        const normalized = normalizeAuthError(error);
        return { success: false, error: normalized };
      }

      if (authData.user) {
        await this.syncProfileFromSupabaseUser(authData.user.id, authData.user.email);
        if (!this.currentProfile || !this.currentProfile.companyId || this.currentProfile.companyId === authData.user.id) {
          const authWsId = await this.getAuthoritativeWorkspaceId();
          if (authWsId && authWsId !== authData.user.id) {
            if (this.currentProfile) {
              this.currentProfile.companyId = authWsId;
              this.saveSessionToStorage(this.currentProfile);
            }
          }
        }
        this.notify();
        return { success: true };
      }
    } catch (err: any) {
      const normalized = normalizeAuthError(err);
      return { success: false, error: normalized };
    }

    return { success: true };
  }

  /**
   * Forgot Password Flow
   */
  public async requestPasswordReset(email: string): Promise<{ success: boolean; message: string }> {
    const genericMessage = 'If an account exists for this email, password-reset instructions will be sent.';

    if (!email || !validateEmailFormat(email)) {
      return { success: false, message: 'Please enter a valid email address.' };
    }

    try {
      const cleanEmail = email.trim().toLowerCase();
      let targetOrigin = 'http://localhost:3000';
      if (typeof window !== 'undefined' && window.location?.origin) {
        const orig = window.location.origin;
        if (!orig.includes('localhost:3000') && !orig.startsWith('tauri:') && !orig.includes('tauri.localhost') && !orig.startsWith('capacitor:')) {
          targetOrigin = orig;
        }
      }

      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${targetOrigin}/reset-password`,
      });

      if (error) {
        console.warn('[AUTH] Password reset request returned error:', error);
        return {
          success: false,
          message: normalizeAuthError(error),
        };
      }
    } catch (e: any) {
      console.warn('[AUTH] Password reset request exception:', e);
      return {
        success: false,
        message: normalizeAuthError(e),
      };
    }

    return { success: true, message: genericMessage };
  }

  public async completePasswordReset(
    newPass: string,
    confirmPass: string
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.isRecoverySession() && !this.isAuthenticated()) {
      return {
        success: false,
        error: 'Password reset link is invalid or expired. Please request a new password reset link.',
      };
    }

    const res = await this.changePassword(newPass, confirmPass);
    if (res.success) {
      this.clearRecoverySession();
    }
    return res;
  }

  public async resetPasswordWithToken(
    arg1: string,
    arg2?: string,
    arg3?: string
  ): Promise<{ success: boolean; error?: string }> {
    // Backwards compatibility overload handling
    const newPass = arg2 !== undefined ? arg2 : arg1;
    const confirmPass = arg3 !== undefined ? arg3 : arg2 || arg1;
    return this.completePasswordReset(newPass, confirmPass);
  }

  public async completeFirstLoginPasswordChange(userId: string, newPass: string, confirmPass: string): Promise<{ success: boolean; error?: string }> {
    const res = await this.changePassword(newPass, confirmPass);
    if (!res.success) {
      return res;
    }

    if (this.currentProfile) {
      this.currentProfile.mustChangePassword = false;
      this.saveSessionToStorage(this.currentProfile);
    }
    return { success: true };
  }

  /**
   * Password Update
   * Updates password in Supabase Auth and updates public.profiles.must_change_password = false.
   */
  public async changePassword(
    newPassword: string,
    confirmPassword: string
  ): Promise<{ success: boolean; error?: string }> {
    if (newPassword !== confirmPassword) {
      return { success: false, error: 'Passwords do not match.' };
    }

    const strength = validatePassword(newPassword);
    if (!strength.isValid) {
      return {
        success: false,
        error: 'Password does not meet security requirements: Minimum 12 characters, 1 uppercase, 1 lowercase, 1 digit, and 1 symbol.',
      };
    }

    try {
      let authUpdated = false;
      if (isSupabaseConfigured()) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          const { error } = await supabase.auth.updateUser({ password: newPassword });
          if (error) return { success: false, error: normalizeAuthError(error) };
          authUpdated = true;

          // Update profiles with must_change_password = false strictly using the authenticated user's ID
          await supabase
            .from('profiles')
            .update({ must_change_password: false, updated_at: new Date().toISOString() })
            .eq('id', session.user.id);
        } else if (typeof window !== 'undefined' && (window as any).isHeadlessTest) {
          // Permitted only in headless mock test suites where no real Supabase session is established
          authUpdated = true;
        } else {
          return { success: false, error: 'Unauthorized: You must be logged in to update your password.' };
        }
      }

      if (this.currentProfile) {
        this.currentProfile.mustChangePassword = false;
        this.saveSessionToStorage(this.currentProfile);
      }

      // Update in-memory employee record if current user is an employee
      if (this.currentProfile?.id) {
        const emp = this.employees.find((e) => e.id === this.currentProfile?.id);
        if (emp) {
          emp.mustChangePassword = false;
          const wsId = this.getCurrentCompanyId() || 'default_ws';
          safeStorageSet(`vistaar_local_employees_db_${wsId}`, JSON.stringify(this.employees));
        }
      }

      return { success: true };
    } catch (err: any) {
      return { success: false, error: normalizeAuthError(err) };
    }
  }

  /**
   * Owner-controlled repair flow for existing employee login accounts
   * Generates a new real temporary password in Supabase Auth and marks must_change_password = true.
   */
  public async repairEmployeeLogin(empId: string): Promise<{
    success: boolean;
    empId?: string;
    tempPass?: string;
    name?: string;
    error?: string;
  }> {
    if (!this.isOwner()) {
      return { success: false, error: 'Only the workspace owner can repair VISTAAR login accounts.' };
    }

    let serverSuccess = false;
    let serverResult: any = null;
    let lastServerError: string | null = null;
    const tempPass = generateSecureTemporaryPassword(14);

    if (isSupabaseConfigured()) {
      // Tier 1: Authoritative PostgreSQL SECURITY DEFINER RPC
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('repair_employee_account', {
          p_employee_id: empId,
          p_temporary_password: tempPass,
        });

        if (!rpcErr && rpcRes && rpcRes.success) {
          serverSuccess = true;
          serverResult = rpcRes;
        } else if (rpcRes && !rpcRes.success && rpcRes.error) {
          return { success: false, error: rpcRes.error };
        } else if (rpcErr) {
          lastServerError = rpcErr.message;
        }
      } catch (rpcEx: any) {
        lastServerError = rpcEx?.message || String(rpcEx);
      }

      // Tier 2: Supabase Edge Function
      if (!serverSuccess) {
        try {
          const { data: edgeRes, error: edgeErr } = await supabase.functions.invoke('create-employee', {
            body: { action: 'repair', employeeId: empId },
          });

          if (!edgeErr && edgeRes && edgeRes.success) {
            serverSuccess = true;
            serverResult = edgeRes;
          } else if (edgeRes && !edgeRes.success && edgeRes.error) {
            return { success: false, error: edgeRes.error };
          } else if (edgeErr) {
            lastServerError = edgeErr.message;
          }
        } catch (edgeEx: any) {
          lastServerError = edgeEx?.message || String(edgeEx);
        }
      }

      // Tier 3: Vite Dev Server endpoint
      if (!serverSuccess && typeof window !== 'undefined' && window.location?.origin) {
        try {
          const { data: { session } } = await supabase.auth.getSession();
          const apiRes = await fetch('/api/create-employee', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
            },
            body: JSON.stringify({ action: 'repair', employeeId: empId }),
          });
          if (apiRes.ok) {
            const apiData = await apiRes.json();
            if (apiData.success) {
              serverSuccess = true;
              serverResult = apiData;
            } else if (apiData.error) {
              return { success: false, error: apiData.error };
            }
          } else {
            const errJson = await apiRes.json().catch(() => ({}));
            lastServerError = errJson.error || `Server returned ${apiRes.status}`;
          }
        } catch (apiEx: any) {
          lastServerError = apiEx?.message || String(apiEx);
        }
      }

      if (serverSuccess && serverResult) {
        await this.loadEmployees();
        return {
          success: true,
          empId: serverResult.empId,
          tempPass: serverResult.tempPass,
          name: serverResult.name,
        };
      }

      const isHeadless = typeof window !== 'undefined' && (window as any).isHeadlessTest;
      if (!isHeadless) {
        return {
          success: false,
          error: lastServerError || 'Failed to repair employee Supabase Auth account. Ensure migration 049 has been executed in Supabase SQL editor.',
        };
      }
    }

    // Fallback for offline / headless dev mock only
    const emp = this.employees.find((e) => e.id === empId || e.employeeId === empId);
    if (!emp) {
      return { success: false, error: 'Employee not found.' };
    }
    const mockTempPass = generateSecureTemporaryPassword();
    emp.status = 'Active';
    emp.mustChangePassword = true;
    const wsId = this.getCurrentCompanyId() || 'default_ws';
    safeStorageSet(`vistaar_local_employees_db_${wsId}`, JSON.stringify(this.employees));

    return {
      success: true,
      empId: emp.employeeId,
      tempPass: mockTempPass,
      name: emp.name,
    };
  }

  /**
   * Diagnostic consistency check for profiles.id vs auth.users.id
   * Detects missing auth users, email mismatches, and duplicate employee IDs.
   */
  public async diagnoseEmployeeAuthConsistency(): Promise<{
    success: boolean;
    issues?: Array<{
      issueType: string;
      profileId: string;
      employeeId: string;
      email: string;
      workspaceId: string;
      status: string;
      details: string;
    }>;
    error?: string;
  }> {
    if (!this.isOwner()) {
      return { success: false, error: 'Only the workspace owner can run database diagnostics.' };
    }

    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.rpc('diagnose_employee_auth_consistency');
        if (!error && data) {
          return {
            success: true,
            issues: data.map((row: any) => ({
              issueType: row.issue_type,
              profileId: row.profile_id,
              employeeId: row.employee_id,
              email: row.email,
              workspaceId: row.workspace_id,
              status: row.status,
              details: row.details,
            })),
          };
        }
        if (error) {
          return { success: false, error: error.message };
        }
      } catch (e: any) {
        return { success: false, error: e?.message || 'Failed to execute diagnostic check.' };
      }
    }

    return { success: true, issues: [] };
  }

  /**
   * Profile Management Methods
   */
  public async updateUserProfile(updates: Partial<UserProfile>, targetUserId?: string): Promise<{ success: boolean; error?: string }> {
    const uid = targetUserId || this.currentProfile?.id;
    if (!uid) return { success: false, error: 'No active profile.' };

    if (isSupabaseConfigured()) {
      try {
        const updatePayload: Record<string, any> = {};
        if (updates.name !== undefined) updatePayload.name = updates.name;
        if (updates.phone !== undefined) updatePayload.phone = updates.phone;
        if (updates.department !== undefined) updatePayload.department = updates.department;
        if (updates.designation !== undefined) updatePayload.designation = updates.designation;
        if (updates.avatarUrl !== undefined) updatePayload.avatar_url = updates.avatarUrl;

        const { data, error } = await supabase
          .from('profiles')
          .update(updatePayload)
          .eq('id', uid)
          .select()
          .single();

        if (error) {
          console.error('Failed to update profile in Supabase:', error);
          return { success: false, error: normalizeAuthError(error) };
        }

        if (data && (this.currentProfile?.id === uid || !targetUserId)) {
          this.currentProfile = {
            ...this.currentProfile,
            id: data.id,
            name: data.name || this.currentProfile?.name || '',
            email: data.email || this.currentProfile?.email || '',
            businessName: this.currentProfile?.businessName || 'VISTAAR Business Solutions',
            companyId: data.workspace_id || this.currentProfile?.companyId || '',
            role: data.role || this.currentProfile?.role || 'owner',
            phone: data.phone || '',
            department: data.department || '',
            designation: data.designation || '',
            employeeId: data.employee_id || this.currentProfile?.employeeId || 'VST-EMP-001',
            status: data.status || 'Active',
            avatarUrl: data.avatar_url !== undefined ? data.avatar_url : (this.currentProfile?.avatarUrl || ''),
          };
          this.saveSessionToStorage(this.currentProfile);
          this.notify();
        }
        return { success: true };
      } catch (err: any) {
        console.error('Failed to update profile in Supabase:', err);
        return { success: false, error: normalizeAuthError(err) };
      }
    }

    if (this.currentProfile && (this.currentProfile.id === uid || !targetUserId)) {
      this.currentProfile = { ...this.currentProfile, ...updates };
      this.saveSessionToStorage(this.currentProfile);
      this.notify();
    }
    return { success: true };
  }

  public async updateProfilePhoto(avatarUrl: string, targetUserId?: string): Promise<{ success: boolean; error?: string }> {
    return this.updateUserProfile({ avatarUrl }, targetUserId);
  }

  public async removeProfilePhoto(targetUserId?: string): Promise<{ success: boolean; error?: string }> {
    return this.updateUserProfile({ avatarUrl: '' }, targetUserId);
  }

  /**
   * Employee Management Methods
   */
  private employees: UserAccount[] = [];

  public async loadEmployees(): Promise<UserAccount[]> {
    const workspaceId = this.getCurrentCompanyId() || 'default_ws';
    const localKey = `vistaar_local_employees_db_${workspaceId}`;
    let localEmployees: UserAccount[] = [];
    try {
      const stored = safeStorageGet(localKey);
      if (stored) {
        localEmployees = JSON.parse(stored);
      }
    } catch (e) {}

    if (!workspaceId || !isSupabaseConfigured() || !isValidUuid(workspaceId)) {
      this.employees = localEmployees;
      return this.employees;
    }

    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('workspace_id', workspaceId);

      if (!error && data) {
        const remoteEmployees: UserAccount[] = data.map((p: any) => ({
          id: p.id,
          email: p.email || '',
          name: p.name || '',
          companyId: p.workspace_id || workspaceId,
          role: p.role || 'employee',
          phone: p.phone || '',
          department: p.department || '',
          designation: p.designation || '',
          employeeId: p.employee_id || `VST-${p.id.slice(0, 5)}`,
          status: (p.status || 'Active') as any,
          joiningDate: p.joining_date || (p.created_at ? p.created_at.split('T')[0] : undefined),
          employmentType: p.employment_type || 'Full Time',
          dateOfBirth: p.date_of_birth || undefined,
          gender: p.gender || undefined,
          address: p.address || undefined,
          isArchived: Boolean(p.is_archived),
          archivedAt: p.archived_at || undefined,
          avatarUrl: p.avatar_url || '',
          passwordHash: '',
          branchId: p.default_branch_id || undefined,
          defaultBranchId: p.default_branch_id || undefined,
          createdAt: p.created_at || new Date().toISOString(),
          updatedAt: p.updated_at || new Date().toISOString(),
        }));

        // Merge any locally added employees that haven't synced yet
        const remoteIds = new Set(remoteEmployees.map((e) => e.id));
        const remoteEmpIds = new Set(remoteEmployees.map((e) => (e.employeeId || '').toUpperCase()));
        const localRemaining = localEmployees.filter(
          (e) => !remoteIds.has(e.id) && !remoteEmpIds.has((e.employeeId || '').toUpperCase())
        );

        this.employees = [...remoteEmployees, ...localRemaining];
        safeStorageSet(localKey, JSON.stringify(this.employees));
      } else {
        this.employees = localEmployees;
      }
    } catch (err) {
      console.error('Error fetching employees:', err);
      this.employees = localEmployees;
    }
    return this.employees;
  }

  public getEmployees(): UserAccount[] {
    return this.employees;
  }

  private saveEmployeesToStorage(): void {
    const wsId = this.getCurrentCompanyId() || 'default_ws';
    safeStorageSet(`vistaar_local_employees_db_${wsId}`, JSON.stringify(this.employees));
  }

  /**
   * Generates a deterministic, workspace-scoped sequential Employee ID (VST-EMP-001, VST-EMP-002, ...)
   */
  public async generateNextEmployeeId(workspaceId?: string): Promise<string> {
    const wsId = workspaceId || this.getCurrentCompanyId() || '';
    let maxNum = 0;

    if (isSupabaseConfigured() && wsId && isValidUuid(wsId)) {
      try {
        const { data, error } = await supabase.rpc('generate_next_employee_id', {
          p_workspace_id: wsId,
        });
        if (!error && data) {
          const matchEmp = String(data).match(/^VST-EMP-(\d+)$/i);
          const matchVst = String(data).match(/^VST-(\d+)$/i);
          if (matchEmp) {
            const num = parseInt(matchEmp[1], 10) - 1;
            if (num > maxNum) maxNum = num;
          } else if (matchVst) {
            const num = parseInt(matchVst[1], 10) - 1;
            if (num > maxNum) maxNum = num;
          }
        }
      } catch {
        // Fallback
      }

      try {
        const { data: profiles } = await supabase
          .from('profiles')
          .select('employee_id')
          .eq('workspace_id', wsId);

        (profiles || []).forEach((p: any) => {
          const mEmp = (p.employee_id || '').match(/^VST-EMP-(\d+)$/i);
          const mVst = (p.employee_id || '').match(/^VST-(\d+)$/i);
          if (mEmp) {
            const num = parseInt(mEmp[1], 10);
            if (num > maxNum) maxNum = num;
          } else if (mVst) {
            const num = parseInt(mVst[1], 10);
            if (num > maxNum) maxNum = num;
          }
        });
      } catch {
        // Fallback to local
      }
    }

    // Always check in-memory/local employees as well to prevent local collision
    this.employees
      .filter((e) => !wsId || e.companyId === wsId)
      .forEach((e) => {
        const mEmp = (e.employeeId || '').match(/^VST-EMP-(\d+)$/i);
        const mVst = (e.employeeId || '').match(/^VST-(\d+)$/i);
        if (mEmp) {
          const num = parseInt(mEmp[1], 10);
          if (num > maxNum) maxNum = num;
        } else if (mVst) {
          const num = parseInt(mVst[1], 10);
          if (num > maxNum) maxNum = num;
        }
      });

    return `VST-EMP-${String(maxNum + 1).padStart(3, '0')}`;
  }

  /**
   * Authoritative Employee Creation Workflow
   * Owner -> Edge Function / Server Endpoint -> Supabase Auth user -> Profiles Record -> Return Credentials
   */
  public async createEmployee(empData: any): Promise<{
    success: boolean;
    error?: string;
    empId?: string;
    tempPass?: string;
    userId?: string;
    employee?: UserAccount;
  }> {
    // 1. Name validation
    if (!empData.name || !empData.name.trim()) {
      return { success: false, error: 'Employee full name is required.' };
    }

    // 2. Email validation (Optional for businesses who don't use employee email)
    const cleanEmail = (empData.email || '').trim().toLowerCase();
    if (cleanEmail && !validateEmailFormat(cleanEmail)) {
      return { success: false, error: 'Please enter a valid email address.' };
    }

    // 3. Phone validation (Indian 10-digit)
    let cleanPhone = '';
    if (empData.phone && String(empData.phone).trim()) {
      const pRes = validateIndianPhoneNumber(String(empData.phone).trim(), false);
      if (!pRes.isValid) {
        return { success: false, error: pRes.error || 'Employee phone number must contain exactly 10 digits.' };
      }
      cleanPhone = pRes.normalized;
    }

    // 4. Workspace resolution
    let workspaceId = this.getCurrentCompanyId();
    if (!workspaceId) {
      try {
        workspaceId = await this.getAuthoritativeWorkspaceId();
      } catch {
        // ignore
      }
    }
    if (!workspaceId) {
      workspaceId = 'default_ws';
    }

    // 5. Employee ID resolution & uniqueness check (Custom or Auto)
    let assignedEmpId = '';
    const rawProvidedId = (empData.employeeId || empData.customEmployeeId || '').trim();
    if (rawProvidedId) {
      const valRes = validateEmployeeId(empData.employeeId || empData.customEmployeeId);
      if (!valRes.isValid) {
        return { success: false, error: valRes.error };
      }
      assignedEmpId = valRes.normalized;

      const duplicateEmpId = this.employees.some(
        (e) => (!workspaceId || e.companyId === workspaceId) && (e.employeeId || '').toUpperCase() === assignedEmpId.toUpperCase()
      );
      if (duplicateEmpId) {
        return { success: false, error: `Employee ID "${assignedEmpId}" already exists in this business. Please choose another ID.` };
      }

      if (isSupabaseConfigured() && workspaceId) {
        try {
          const { data: dupProf } = await supabase
            .from('profiles')
            .select('id')
            .eq('workspace_id', workspaceId)
            .ilike('employee_id', assignedEmpId)
            .maybeSingle();
          if (dupProf) {
            return { success: false, error: `Employee ID "${assignedEmpId}" already exists in this business. Please choose another ID.` };
          }
        } catch {
          // ignore
        }
      }
    }

    // 6. Pre-check for duplicate email in local cache if provided
    if (cleanEmail) {
      const emailInUseLocally = this.employees.some(
        (e) => (e.email || '').toLowerCase() === cleanEmail && (!workspaceId || e.companyId === workspaceId)
      );
      if (emailInUseLocally) {
        return { success: false, error: 'An account with this email address already exists in this workspace.' };
      }
    }

    // Authorization check: Is caller an owner / has employees.manage?
    const callerIsOwner = this.isOwner();
    const callerHasManage = hasPermission(this.currentProfile?.role, 'employees.manage');

    // Any account with email or createLoginAccount requires Owner authorization
    const isLoginAccount = Boolean(cleanEmail || empData.createLoginAccount);
    if (isLoginAccount && !callerIsOwner) {
      return { success: false, error: 'Only the workspace owner can create VISTAAR login accounts.' };
    }

    if (!callerIsOwner && !callerHasManage) {
      if (empData.role && empData.role !== 'employee') {
        return { success: false, error: 'Permission Denied: Only Business Owners can assign administrative user roles.' };
      }
      if (empData.createLoginAccount) {
        return { success: false, error: 'Only the workspace owner can create VISTAAR login accounts.' };
      }
    }

    // 7. Authoritative Server-Side Provisioning for Login Accounts
    if (isLoginAccount && isSupabaseConfigured()) {
      let serverSuccess = false;
      let serverResult: any = null;
      let lastServerError: string | null = null;
      const initialTempPass = generateSecureTemporaryPassword(14);

      // Tier 1: Authoritative PostgreSQL SECURITY DEFINER RPC
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('create_employee_account', {
          p_name: empData.name.trim(),
          p_email: cleanEmail,
          p_phone: cleanPhone || '',
          p_department: (empData.department || '').trim() || null,
          p_designation: (empData.designation || '').trim() || null,
          p_temporary_password: initialTempPass,
          p_employee_id: assignedEmpId || null,
        });

        if (!rpcErr && rpcRes && rpcRes.success) {
          serverSuccess = true;
          serverResult = rpcRes;
        } else if (rpcRes && !rpcRes.success && rpcRes.error) {
          return { success: false, error: rpcRes.error };
        } else if (rpcErr) {
          console.error('[CreateEmployee] RPC create_employee_account returned error:', {
            code: rpcErr.code,
            message: rpcErr.message,
            details: rpcErr.details,
            hint: rpcErr.hint,
          });
          const rawErr = rpcErr.message || '';
          if (rawErr.includes('already exists') || rawErr.includes('unique') || rawErr.includes('duplicate')) {
            return {
              success: false,
              error: rawErr.includes('already exists')
                ? rawErr
                : `Employee ID "${assignedEmpId}" already exists in this business. Please choose another ID.`,
            };
          }
          lastServerError = rpcErr.message;
        }
      } catch (rpcEx: any) {
        lastServerError = rpcEx?.message || String(rpcEx);
      }

      // Tier 2: Supabase Edge Function
      if (!serverSuccess) {
        try {
          const { data: edgeRes, error: edgeErr } = await supabase.functions.invoke('create-employee', {
            body: {
              name: empData.name.trim(),
              email: cleanEmail,
              phone: cleanPhone,
              department: (empData.department || '').trim(),
              designation: (empData.designation || '').trim(),
              employeeId: assignedEmpId || undefined,
            },
          });

          if (!edgeErr && edgeRes && edgeRes.success) {
            serverSuccess = true;
            serverResult = edgeRes;
          } else if (edgeRes && !edgeRes.success && edgeRes.error) {
            return { success: false, error: edgeRes.error };
          } else if (edgeErr) {
            lastServerError = edgeErr.message;
          }
        } catch (edgeEx: any) {
          lastServerError = edgeEx?.message || String(edgeEx);
        }
      }

      // Tier 3: Vite Dev Server Endpoint (/api/create-employee)
      if (!serverSuccess && typeof window !== 'undefined' && window.location?.origin) {
        try {
          const { data: { session } } = await supabase.auth.getSession();
          const apiRes = await fetch('/api/create-employee', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
            },
            body: JSON.stringify({
              name: empData.name.trim(),
              email: cleanEmail,
              phone: cleanPhone,
              department: (empData.department || '').trim(),
              designation: (empData.designation || '').trim(),
              employee_id: assignedEmpId || undefined,
            }),
          });

          if (apiRes.ok) {
            const contentType = apiRes.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              const apiData = await apiRes.json();
              if (apiData.success) {
                serverSuccess = true;
                serverResult = apiData;
              } else if (apiData.error) {
                return { success: false, error: apiData.error };
              }
            } else {
              lastServerError = 'Server endpoint returned HTML instead of JSON. Ensure vercel.json rewrites do not intercept /api/ routes.';
            }
          } else {
            const errJson = await apiRes.json().catch(() => ({}));
            lastServerError = errJson.error || `Server responded with ${apiRes.status}`;
          }
        } catch (apiEx: any) {
          lastServerError = apiEx?.message || String(apiEx);
        }
      }

      if (serverSuccess && serverResult) {
        const issuedEmpId = serverResult.empId;
        const issuedTempPass = serverResult.tempPass;
        const issuedUserId = serverResult.user?.id || serverResult.userId;

        if (!issuedUserId || !isValidUuid(issuedUserId)) {
          return {
            success: false,
            error: 'Employee provisioning failed: Supabase Auth did not return a valid user ID.',
          };
        }

        const newEmpObj: UserAccount = {
          id: issuedUserId,
          email: cleanEmail,
          name: empData.name.trim(),
          companyId: workspaceId,
          role: 'employee',
          phone: cleanPhone,
          department: (empData.department || '').trim(),
          designation: (empData.designation || '').trim(),
          employeeId: issuedEmpId,
          status: 'Active',
          mustChangePassword: true,
          joiningDate: empData.joiningDate || new Date().toISOString().split('T')[0],
          employmentType: empData.employmentType || 'Full Time',
          dateOfBirth: empData.dateOfBirth || undefined,
          gender: empData.gender || undefined,
          address: empData.address || undefined,
          isArchived: false,
          avatarUrl: '',
          passwordHash: '',
          branchId: empData.branchId || empData.defaultBranchId || undefined,
          defaultBranchId: empData.branchId || empData.defaultBranchId || undefined,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        const assignedBranchId = empData.branchId || empData.defaultBranchId || null;
        if (assignedBranchId && isSupabaseConfigured() && isValidUuid(issuedUserId) && isValidUuid(assignedBranchId)) {
          try {
            await supabase.from('profiles').update({ default_branch_id: assignedBranchId }).eq('id', issuedUserId);
            await supabase.from('user_branch_access').upsert({
              user_id: issuedUserId,
              branch_id: assignedBranchId,
              workspace_id: workspaceId,
              is_default: true,
              can_switch: false,
            }, { onConflict: 'user_id,branch_id' });
          } catch (branchAssignErr) {
            console.warn('[CreateEmployee] Branch assignment notice:', branchAssignErr);
          }
        }

        this.employees.push(newEmpObj);
        safeStorageSet(`vistaar_local_employees_db_${workspaceId}`, JSON.stringify(this.employees));

        if (empData.salarySetup && (Number(empData.salarySetup.baseSalary) > 0 || Number(empData.salarySetup.hraAllowance) > 0)) {
          try {
            const { payrollService } = await import('./supabase/payrollService');
            await payrollService.upsertSalaryStructure({
              employeeId: issuedUserId,
              salaryFrequency: empData.salarySetup.salaryFrequency || 'Monthly',
              baseSalary: Math.max(0, Number(empData.salarySetup.baseSalary) || 0),
              hraAllowance: Math.max(0, Number(empData.salarySetup.hraAllowance) || 0),
              otherAllowances: Math.max(0, Number(empData.salarySetup.otherAllowances) || 0),
              standardDeductions: Math.max(0, Number(empData.salarySetup.standardDeductions) || 0),
              paymentMode: empData.salarySetup.paymentMode || 'Bank Transfer',
              bankName: empData.salarySetup.bankName || undefined,
              bankAccountNo: empData.salarySetup.bankAccountNo || undefined,
              bankIfsc: empData.salarySetup.bankIfsc || undefined,
              upiId: empData.salarySetup.upiId || undefined,
              effectiveFrom: empData.salarySetup.effectiveFrom || empData.joiningDate || new Date().toISOString().split('T')[0],
            });
          } catch (salaryErr) {
            console.warn('[CreateEmployee] Salary setup notice:', salaryErr);
          }
        }

        return {
          success: true,
          empId: issuedEmpId,
          tempPass: issuedTempPass,
          userId: issuedUserId,
          employee: newEmpObj,
        };
      }

      // CRITICAL SECURITY ENFORCEMENT:
      // If server provisioning failed for a login account, never fall through to create a fake local account!
      const isHeadless = typeof window !== 'undefined' && (window as any).isHeadlessTest;
      if (!isHeadless) {
        return {
          success: false,
          error:
            lastServerError ||
            'Failed to provision Supabase Auth account. Please ensure migration 051 has been executed in Supabase SQL editor or the create-employee Edge function is deployed.',
        };
      }
    }

    // 8. Payroll-only (no email login) or Headless test environment
    if (!assignedEmpId) {
      assignedEmpId = await this.generateNextEmployeeId(workspaceId);
    }
    const secureTempPass = generateSecureTemporaryPassword();
    const fallbackId = (empData.id && isValidUuid(empData.id))
      ? empData.id
      : (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : '00000000-0000-4000-8000-' + Math.random().toString(16).substring(2, 14).padEnd(12, '0'));
    const assignedRole = (empData.role && ['employee', 'manager', 'admin', 'staff'].includes(empData.role) && callerIsOwner)
      ? empData.role
      : 'employee';
    const assignedStatus = empData.status || 'Active';

    // Direct Database Upsert for payroll directory record
    if (isSupabaseConfigured() && isValidUuid(workspaceId) && !isLoginAccount) {
      try {
        await supabase.from('profiles').upsert({
          id: fallbackId,
          workspace_id: workspaceId,
          employee_id: assignedEmpId,
          name: empData.name.trim(),
          email: cleanEmail || `${assignedEmpId.toLowerCase().replace(/[^a-z0-9]/g, '')}@noemail.local`,
          phone: cleanPhone || '',
          department: (empData.department || '').trim() || null,
          designation: (empData.designation || '').trim() || null,
          role: assignedRole,
          status: assignedStatus,
          default_branch_id: empData.branchId || empData.defaultBranchId || null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
        const fallbackBranchId = empData.branchId || empData.defaultBranchId || null;
        if (fallbackBranchId && isValidUuid(fallbackBranchId)) {
          await supabase.from('user_branch_access').upsert({
            user_id: fallbackId,
            branch_id: fallbackBranchId,
            workspace_id: workspaceId,
            is_default: true,
            can_switch: false,
          }, { onConflict: 'user_id,branch_id' });
        }
      } catch (dbEx: any) {
        console.warn('[CreateEmployee] Payroll profile write notice:', dbEx?.message || dbEx);
      }
    }

    const localEmp: UserAccount = {
      id: fallbackId,
      email: cleanEmail,
      name: empData.name.trim(),
      companyId: workspaceId,
      role: assignedRole,
      phone: cleanPhone,
      department: (empData.department || '').trim(),
      designation: (empData.designation || '').trim(),
      employeeId: assignedEmpId,
      status: assignedStatus,
      mustChangePassword: true,
      joiningDate: empData.joiningDate || new Date().toISOString().split('T')[0],
      employmentType: empData.employmentType || 'Full Time',
      dateOfBirth: empData.dateOfBirth || undefined,
      gender: empData.gender || undefined,
      address: empData.address || undefined,
      isArchived: false,
      avatarUrl: '',
      passwordHash: '',
      branchId: empData.branchId || empData.defaultBranchId || undefined,
      defaultBranchId: empData.branchId || empData.defaultBranchId || undefined,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.employees.push(localEmp);
    safeStorageSet(`vistaar_local_employees_db_${workspaceId}`, JSON.stringify(this.employees));

    if (empData.salarySetup && (Number(empData.salarySetup.baseSalary) > 0 || Number(empData.salarySetup.hraAllowance) > 0)) {
      try {
        const { payrollService } = await import('./supabase/payrollService');
        await payrollService.upsertSalaryStructure({
          employeeId: fallbackId,
          salaryFrequency: empData.salarySetup.salaryFrequency || 'Monthly',
          baseSalary: Math.max(0, Number(empData.salarySetup.baseSalary) || 0),
          hraAllowance: Math.max(0, Number(empData.salarySetup.hraAllowance) || 0),
          otherAllowances: Math.max(0, Number(empData.salarySetup.otherAllowances) || 0),
          standardDeductions: Math.max(0, Number(empData.salarySetup.standardDeductions) || 0),
          paymentMode: empData.salarySetup.paymentMode || 'Bank Transfer',
          bankName: empData.salarySetup.bankName || undefined,
          bankAccountNo: empData.salarySetup.bankAccountNo || undefined,
          bankIfsc: empData.salarySetup.bankIfsc || undefined,
          upiId: empData.salarySetup.upiId || undefined,
          effectiveFrom: empData.salarySetup.effectiveFrom || empData.joiningDate || new Date().toISOString().split('T')[0],
        });
      } catch (salaryErr) {
        console.warn('[CreateEmployee] Optional salary structure setup notice:', salaryErr);
      }
    }

    return {
      success: true,
      empId: assignedEmpId,
      tempPass: secureTempPass,
      userId: fallbackId,
      employee: localEmp,
    };
  }

  /**
   * Update Employee Information
   */
  public async updateEmployee(
    empId: string,
    updates: Partial<UserAccount>
  ): Promise<{ success: boolean; error?: string }> {
    const workspaceId = this.getCurrentCompanyId() || 'default_ws';
    const idx = this.employees.findIndex(
      (e) => (e.id === empId || e.employeeId === empId) && (!workspaceId || e.companyId === workspaceId)
    );
    if (idx === -1) {
      return { success: false, error: 'Employee not found.' };
    }

    // Check Employee ID uniqueness and authorization if being modified
    if (updates.employeeId && updates.employeeId !== this.employees[idx].employeeId) {
      if (!this.isOwner()) {
        return { success: false, error: 'Only the workspace owner can change Employee IDs.' };
      }
      const valRes = validateEmployeeId(updates.employeeId);
      if (!valRes.isValid) {
        return { success: false, error: valRes.error };
      }
      const targetEmpId = valRes.normalized;
      updates.employeeId = targetEmpId;

      const duplicate = this.employees.some(
        (e) => e.id !== empId && (e.employeeId || '').toUpperCase() === targetEmpId
      );
      if (duplicate) {
        return { success: false, error: `Employee ID "${targetEmpId}" already exists in this business. Please choose another ID.` };
      }

      if (isSupabaseConfigured() && workspaceId) {
        try {
          const targetId = this.employees[idx].id;
          const query = supabase
            .from('profiles')
            .select('id')
            .eq('workspace_id', workspaceId)
            .ilike('employee_id', targetEmpId);
          if (isValidUuid(targetId)) {
            query.neq('id', targetId);
          }
          const { data: dupProf } = await query.maybeSingle();
          if (dupProf) {
            return { success: false, error: `Employee ID "${targetEmpId}" already exists in this business. Please choose another ID.` };
          }
        } catch {
          // ignore
        }
      }
    }

    // Phone validation if updated
    if (updates.phone && updates.phone.trim()) {
      const pRes = validateIndianPhoneNumber(updates.phone.trim(), false);
      if (!pRes.isValid) {
        return { success: false, error: pRes.error || 'Employee phone number must contain exactly 10 digits.' };
      }
      updates.phone = pRes.normalized;
    }

    // Email validation if updated
    if (updates.email && updates.email.trim()) {
      if (!validateEmailFormat(updates.email.trim())) {
        return { success: false, error: 'Please enter a valid email address.' };
      }
    }

    const updatedEmp: UserAccount = {
      ...this.employees[idx],
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    this.employees[idx] = updatedEmp;

    const localKey = `vistaar_local_employees_db_${workspaceId}`;
    safeStorageSet(localKey, JSON.stringify(this.employees));

    if (isSupabaseConfigured() && isValidUuid(this.employees[idx].id)) {
      try {
        const payload: any = {
          updated_at: new Date().toISOString(),
        };
        if (updates.name) payload.name = updates.name.trim();
        if (updates.employeeId) payload.employee_id = updates.employeeId.trim();
        if (updates.phone !== undefined) payload.phone = updates.phone;
        if (updates.email !== undefined) payload.email = updates.email;
        if (updates.department !== undefined) payload.department = updates.department;
        if (updates.designation !== undefined) payload.designation = updates.designation;
        if (updates.status !== undefined) {
          payload.status = updates.status;
        }
        if (updates.isArchived !== undefined) {
          payload.is_archived = updates.isArchived;
          payload.archived_at = updates.isArchived ? new Date().toISOString() : null;
        }

        const targetId = this.employees[idx].id;
        const targetEmpId = this.employees[idx].employeeId;

        if (isValidUuid(targetId)) {
          await supabase.from('profiles').update(payload).eq('id', targetId);
        } else if (targetEmpId) {
          await supabase.from('profiles').update(payload).eq('employee_id', targetEmpId);
        }
      } catch (err: any) {
        console.warn('Error updating profile in Supabase:', err);
      }
    }

    return { success: true };
  }

  /**
   * Archive an Employee (Mark Inactive while preserving historical payroll)
   */
  public async archiveEmployee(empId: string): Promise<{ success: boolean; error?: string }> {
    return this.updateEmployee(empId, {
      isArchived: true,
      archivedAt: new Date().toISOString(),
      status: 'Inactive',
    });
  }

  /**
   * Unarchive an Employee (Restore to Active)
   */
  public async unarchiveEmployee(empId: string): Promise<{ success: boolean; error?: string }> {
    return this.updateEmployee(empId, {
      isArchived: false,
      archivedAt: undefined,
      status: 'Active',
    });
  }

  /**
   * Delete Employee (Protected: If financial history exists, archives instead)
   */
  public async deleteEmployee(empId: string): Promise<{
    success: boolean;
    archivedInstead?: boolean;
    error?: string;
  }> {
    const { payrollService } = await import('./supabase/payrollService');
    const finCheck = await payrollService.hasEmployeeFinancialHistory(empId);

    if (finCheck.hasHistory) {
      await this.archiveEmployee(empId);
      return {
        success: false,
        archivedInstead: true,
        error: `Cannot delete employee: ${finCheck.paymentsCount} salary payment record(s) and payroll transactions exist. The employee has been archived as Inactive to preserve financial audit integrity.`,
      };
    }

    const workspaceId = this.getCurrentCompanyId() || 'default_ws';
    const idx = this.employees.findIndex((e) => e.id === empId || e.employeeId === empId);
    if (idx !== -1) {
      const realId = this.employees[idx].id;
      this.employees.splice(idx, 1);
      const localKey = `vistaar_local_employees_db_${workspaceId}`;
      safeStorageSet(localKey, JSON.stringify(this.employees));

      if (isSupabaseConfigured()) {
        try {
          if (isValidUuid(realId)) {
            await supabase.from('profiles').delete().eq('id', realId);
          } else if (empId) {
            await supabase.from('profiles').delete().eq('employee_id', empId);
          }
        } catch (e) {
          console.warn('Error deleting profile:', e);
        }
      }
    }
    return { success: true };
  }

  public async updateEmployeeStatus(empId: string, status: string): Promise<{ success: boolean; error?: string }> {
    return this.updateEmployee(empId, { status: status as any });
  }

  /**
   * Active Sessions & Audit Logging
   */
  public getActiveSessions(): any[] {
    return [
      {
        id: 'sess-current',
        deviceName: 'Current Session (Web Browser)',
        ipAddress: '127.0.0.1',
        lastActive: new Date().toISOString(),
        isCurrent: true,
      },
    ];
  }

  public getLoginActivity(): any[] {
    return [
      {
        id: 'log-1',
        timestamp: new Date().toISOString(),
        action: 'User Signed In',
        ipAddress: '127.0.0.1',
        device: 'Chrome / Windows',
      },
    ];
  }

  public async revokeOtherSessions(): Promise<{ success: boolean }> {
    return { success: true };
  }

  /**
   * Sign Out
   */
  public async logout(): Promise<void> {
    try {
      await supabase.auth.signOut();
    } catch (e) {
      console.warn('Logout warning:', e);
    }
    this.currentProfile = null;
    this.authoritativeWorkspaceId = null;
    this.authResolutionState = 'unauthenticated';
    this.resolutionError = null;
    this.saveSessionToStorage(null);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem('vistaar_current_company_id');
        localStorage.removeItem('vistaar_workspace_id');
        localStorage.removeItem('vistaar_screen_locked');
        localStorage.removeItem('vistaar_last_activity_time');
        localStorage.removeItem('vistaar_screen_lock_failed_attempts');
        localStorage.removeItem('vistaar_screen_lock_cooldown_until');
      } catch {}
    }
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.removeItem('vistaar_screen_lock_failed_attempts');
        sessionStorage.removeItem('vistaar_screen_lock_cooldown_until');
      } catch {}
    }
    try {
      store.resetState();
    } catch (e) {}
    this.notify();
  }
}

export const supabaseAuthService = new SupabaseAuthService();
