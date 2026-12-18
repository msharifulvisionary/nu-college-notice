import { createClient, Session, SupabaseClient } from '@supabase/supabase-js';
import { College, Notice } from '../types';
import { sortNoticesByDateDesc } from './dateSort';

const rawSupabaseUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
const supabaseUrl =
  rawSupabaseUrl && !/^https?:\/\//i.test(rawSupabaseUrl)
    ? `https://${rawSupabaseUrl}`
    : rawSupabaseUrl;
const supabasePublishableKey = (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || '').trim();

export const isSupabaseConfigured = Boolean(supabaseUrl && supabasePublishableKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabasePublishableKey)
  : null;

export function getSupabaseUrl(): string {
  return supabaseUrl || 'Not configured';
}

function isNetworkFetchFailure(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('err_name_not_resolved') ||
    lower.includes('network request failed')
  );
}

export function formatSupabaseConnectionError(rawMessage?: string): string {
  if (!rawMessage) {
    return 'Supabase সার্ভারের সাথে সংযোগ করা যাচ্ছে না। অনুগ্রহ করে প্রজেক্ট ও নেটওয়ার্ক যাচাই করুন।';
  }
  if (isNetworkFetchFailure(rawMessage)) {
    return 'Supabase সার্ভারের সাথে সংযোগ করা যায়নি — প্রজেক্টটি Paused/অফলাইন আছে কি না অথবা VITE_SUPABASE_URL ঠিক আছে কি না যাচাই করুন।';
  }
  return `Supabase থেকে ডাটা আনতে সমস্যা হয়েছে (${rawMessage})`;
}

export async function testSupabaseConnection(): Promise<boolean> {
  if (!supabase) return false;
  try {
    const { error } = await supabase.from('colleges').select('id').limit(1);
    if (error) {
      console.warn('[Supabase] Connection check failed:', error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('[Supabase] Connection check exception:', err);
    return false;
  }
}

export async function fetchColleges(onlyActive = false): Promise<College[]> {
  if (!supabase) {
    throw new Error('Supabase সেটিংস পাওয়া যায়নি, Cloudflare এর Build variables চেক করুন');
  }

  let query = supabase
    .from('colleges')
    .select('*')
    .order('created_at', { ascending: false });

  if (onlyActive) {
    query = query.eq('is_active', true);
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(error.message);
  }

  return (data || []) as College[];
}

export async function fetchRecentNotices(limit = 200): Promise<Notice[]> {
  if (!supabase) {
    throw new Error('Supabase সেটিংস পাওয়া যায়নি, Cloudflare এর Build variables চেক করুন');
  }

  let { data, error } = await supabase
    .from('notices')
    .select('*, colleges(name)')
    .order('published_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(limit);

  // যদি notices টেবিলে এখনো published_at কলাম যোগ না হয়ে থাকে, তবে created_at দিয়ে ফলব্যাক
  if (error && error.message.toLowerCase().includes('published_at')) {
    const fallback = await supabase
      .from('notices')
      .select('*, colleges(name)')
      .order('created_at', { ascending: false })
      .limit(limit);
    data = fallback.data;
    error = fallback.error;
  }

  if (error) {
    throw new Error(error.message);
  }

  const mapped = (data || []).map((item: Notice & { colleges?: { name?: string } | null }) => ({
    ...item,
    college_name: item.colleges?.name || 'Govt. College',
  })) as Notice[];

  return sortNoticesByDateDesc(mapped);
}

async function fetchPublicDataFromWorkerApi(): Promise<{
  colleges: College[];
  notices: Notice[];
} | null> {
  if (typeof window === 'undefined') return null;
  try {
    const res = await fetch('/api/public/data', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !contentType.includes('application/json')) {
      return null;
    }
    const payload = (await res.json()) as {
      colleges?: College[];
      notices?: Notice[];
    };
    if (!Array.isArray(payload.colleges) || !Array.isArray(payload.notices)) {
      return null;
    }
    return {
      colleges: payload.colleges,
      notices: sortNoticesByDateDesc(payload.notices),
    };
  } catch {
    return null;
  }
}

export async function loadPublicPortalData(noticeLimit = 100): Promise<{
  supabaseConnected: boolean;
  colleges: College[];
  notices: Notice[];
  errorMessage: string | null;
}> {
  if (!isSupabaseConfigured) {
    const workerData = await fetchPublicDataFromWorkerApi();
    if (workerData) {
      return {
        supabaseConnected: true,
        colleges: workerData.colleges,
        notices: workerData.notices.slice(0, noticeLimit),
        errorMessage: null,
      };
    }
    return {
      supabaseConnected: false,
      colleges: [],
      notices: [],
      errorMessage: 'Supabase সেটিংস পাওয়া যায়নি, Cloudflare এর Build variables চেক করুন',
    };
  }

  try {
    const fetchedColleges = await fetchColleges();
    const fetchedNotices = await fetchRecentNotices(noticeLimit);
    return {
      supabaseConnected: true,
      colleges: fetchedColleges,
      notices: fetchedNotices,
      errorMessage: null,
    };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);

    // সরাসরি ব্রাউজার থেকে Supabase unreachable/ব্লকড হলে Worker API ফলব্যাক চেষ্টা করা হবে
    const workerData = await fetchPublicDataFromWorkerApi();
    if (workerData) {
      return {
        supabaseConnected: true,
        colleges: workerData.colleges,
        notices: workerData.notices.slice(0, noticeLimit),
        errorMessage: null,
      };
    }

    return {
      supabaseConnected: false,
      colleges: [],
      notices: [],
      errorMessage: formatSupabaseConnectionError(rawMsg),
    };
  }
}

const FALLBACK_SESSION_STORAGE_KEY = 'nu_fallback_admin_session';

function readFallbackSession(): Session | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FALLBACK_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session & { expires_at?: number };
    if (!parsed?.access_token) return null;
    if (parsed.expires_at && parsed.expires_at * 1000 < Date.now() - 15000) {
      window.localStorage.removeItem(FALLBACK_SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveFallbackSession(session: Session): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FALLBACK_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // ignore storage errors
  }
}

function clearFallbackSession(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(FALLBACK_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

async function signInViaWorkerFallback(email: string, password: string): Promise<Session | null> {
  if (typeof window === 'undefined') return null;
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ email: email.trim(), password }),
  });

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  if (!contentType.includes('application/json') || /^\s*<!doctype|^\s*<html/i.test(rawText)) {
    return null;
  }

  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (!res.ok) {
    const msg = typeof json.error === 'string' && json.error ? json.error : 'লগইন ব্যর্থ হয়েছে।';
    throw new Error(msg);
  }

  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) return null;

  const fallbackSession = {
    access_token: accessToken,
    refresh_token: typeof json.refresh_token === 'string' ? json.refresh_token : '',
    expires_in: typeof json.expires_in === 'number' ? json.expires_in : 3600,
    expires_at:
      typeof json.expires_at === 'number'
        ? json.expires_at
        : Math.floor(Date.now() / 1000) + 3600,
    token_type: 'bearer',
    user: (json.user as Session['user']) || {
      id: 'admin',
      email: email.trim(),
      aud: 'authenticated',
      role: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      created_at: new Date().toISOString(),
    },
  } as Session;

  saveFallbackSession(fallbackSession);
  return fallbackSession;
}

export async function getAdminSession(): Promise<Session | null> {
  if (supabase) {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (!error && data.session) {
        return data.session;
      }
    } catch {
      // fall through to fallback session
    }
  }
  return readFallbackSession();
}

export async function signInAdmin(email: string, password: string): Promise<Session> {
  if (!supabase) {
    const workerSession = await signInViaWorkerFallback(email, password).catch((err) => {
      throw err instanceof Error ? err : new Error(String(err));
    });
    if (workerSession) return workerSession;
    throw new Error('Supabase সেটিংস পাওয়া যায়নি, Cloudflare এর Build variables চেক করুন।');
  }

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });

    if (error || !data.session) {
      const msg = error?.message || '';
      if (isNetworkFetchFailure(msg)) {
        const workerSession = await signInViaWorkerFallback(email, password);
        if (workerSession) return workerSession;
        throw new Error(formatSupabaseConnectionError(msg));
      }
      throw new Error(msg || 'ভুল ইমেইল অথবা পাসওয়ার্ড! সঠিক তথ্য দিয়ে চেষ্টা করুন।');
    }

    clearFallbackSession();
    return data.session;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isNetworkFetchFailure(msg)) {
      const workerSession = await signInViaWorkerFallback(email, password);
      if (workerSession) return workerSession;
      throw new Error(formatSupabaseConnectionError(msg));
    }
    throw err instanceof Error ? err : new Error(msg);
  }
}

export async function signOutAdmin(): Promise<void> {
  clearFallbackSession();
  if (!supabase) return;
  try {
    await supabase.auth.signOut();
  } catch {
    // Ignore network failures during sign out
  }
}
