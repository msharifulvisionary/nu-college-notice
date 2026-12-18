import React, { useState, useEffect, useCallback, useRef } from 'react';
import { HomePage } from './components/HomePage';
import { AdminLoginModal } from './components/AdminLoginModal';
import { Header } from './components/Header';
import { StatsCards } from './components/StatsCards';
import { CollegeList, CollegeTestUiState, ScanAllUiState } from './components/CollegeList';
import { AddCollegeModal } from './components/AddCollegeModal';
import { NoticeHistory } from './components/NoticeHistory';
import { TelegramTester } from './components/TelegramTester';
import { ScanLogsTab } from './components/ScanLogsTab';
import { OfflineIndicator } from './components/OfflineIndicator';
import {
  AdminBroadcastPayload,
  AutomationStatusResponse,
  College,
  CollegePayload,
  Notice,
  ScanLogEntry,
  SystemStatus,
} from './types';
import {
  isSupabaseConfigured,
  supabase,
  getSupabaseUrl,
  loadPublicPortalData,
  getAdminSession,
  signOutAdmin,
} from './lib/supabase';
import {
  fetchAdminColleges,
  createAdminCollege,
  updateAdminCollege,
  deleteAdminCollege,
  fetchAdminSettings,
  saveAdminSettings,
  sendAdminTelegramTest,
  verifyAdminTelegramBot,
  sendAdminDailyDigest,
  sendAdminBroadcast,
  triggerAdminScanAll,
  triggerAdminTestRun,
  triggerAdminCollegeBaseline,
  fetchAdminTestRunStatus,
  fetchAdminAutomation,
  updateAdminAutomation,
  fetchAdminScanLogs,
  fetchAdminTelegramWebhook,
  registerAdminTelegramWebhook,
} from './lib/adminApi';
import { Building2, Layers, Send, AlertTriangle, CheckCircle2, Activity } from 'lucide-react';

function isAdminPath(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.pathname.startsWith('/admin');
}

export default function App() {
  const [currentView, setCurrentView] = useState<'home' | 'admin'>(() =>
    isAdminPath() ? 'admin' : 'home'
  );
  const [activeTab, setActiveTab] = useState<'colleges' | 'notices' | 'logs' | 'telegram'>(
    'colleges'
  );

  // Auth state (Supabase Auth)
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isAdminLoggedIn, setIsAdminLoggedIn] = useState(false);
  const [adminEmail, setAdminEmail] = useState<string>('');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);

  // Public & Admin Data state
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [colleges, setColleges] = useState<College[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isLoadingAdminColleges, setIsLoadingAdminColleges] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  // Add/Edit College Modal & per-row loading
  const [isCollegeModalOpen, setIsCollegeModalOpen] = useState(false);
  const [editingCollege, setEditingCollege] = useState<College | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [testStates, setTestStates] = useState<Record<string, CollegeTestUiState>>({});
  const [scanAllState, setScanAllState] = useState<ScanAllUiState>({
    isRunning: false,
    run: null,
    error: null,
  });
  const [automationStatus, setAutomationStatus] = useState<AutomationStatusResponse | null>(null);
  const [isLoadingAutomation, setIsLoadingAutomation] = useState(false);
  const [isTogglingAutomation, setIsTogglingAutomation] = useState(false);
  const [scanLogs, setScanLogs] = useState<ScanLogEntry[]>([]);
  const [collegesHealth, setCollegesHealth] = useState<College[]>([]);
  const [isLoadingLogs, setIsLoadingLogs] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);

  const activePollTimersRef = useRef<Record<string, number>>({});
  const scanAllTimerRef = useRef<number | null>(null);

  const navigateView = useCallback((view: 'home' | 'admin') => {
    setCurrentView(view);
    if (typeof window !== 'undefined') {
      const targetPath = view === 'admin' ? '/admin' : '/';
      if (window.location.pathname !== targetPath) {
        window.history.pushState({}, '', targetPath);
      }
    }
  }, []);

  // Sync browser back/forward button
  useEffect(() => {
    const handlePopState = () => {
      setCurrentView(isAdminPath() ? 'admin' : 'home');
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Cleanup active test & scan-all polling timers on unmount
  useEffect(() => {
    return () => {
      Object.keys(activePollTimersRef.current).forEach((collegeId) => {
        window.clearTimeout(activePollTimersRef.current[collegeId]);
      });
      if (scanAllTimerRef.current !== null) {
        window.clearTimeout(scanAllTimerRef.current);
      }
    };
  }, []);

  // Initialize Supabase Auth session & listener
  useEffect(() => {
    let mounted = true;
    const initSession = async () => {
      const session = await getAdminSession();
      if (!mounted) return;
      setIsAdminLoggedIn(Boolean(session?.access_token));
      setAdminEmail(session?.user?.email || '');
      setIsAuthReady(true);
    };
    initSession();

    if (!supabase) {
      setIsAuthReady(true);
      return;
    }

    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      setIsAdminLoggedIn(Boolean(session?.access_token));
      setAdminEmail(session?.user?.email || '');
      setIsAuthReady(true);
    });

    return () => {
      mounted = false;
      authListener.subscription.unsubscribe();
    };
  }, []);

  const handleUnauthorized = useCallback(
    (reason?: string) => {
      setIsAdminLoggedIn(false);
      setAdminEmail('');
      setAuthNotice(
        reason || 'আপনার সেশন মেয়াদোত্তীর্ণ হয়েছে। অনুগ্রহ করে আবার এডমিন লগইন করুন।'
      );
      navigateView('admin');
    },
    [navigateView]
  );

  // Fetch public data directly from Supabase (with automatic Worker fallback & graceful offline handling)
  const fetchPublicData = useCallback(async () => {
    setIsLoadingData(true);
    setDataError(null);

    try {
      const result = await loadPublicPortalData(100);

      setStatus({
        supabase_connected: result.supabaseConnected,
        telegram_configured: result.supabaseConnected,
        telegram_chat_id: result.supabaseConnected ? 'Database Configured' : 'Disconnected',
        supabase_url: getSupabaseUrl(),
        node_env: import.meta.env.MODE || 'production',
      });

      setColleges(result.colleges);
      setNotices(result.notices);

      if (result.errorMessage) {
        console.warn('[Supabase] Unable to load public data:', result.errorMessage);
        setDataError(result.errorMessage);
      }
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : '';
      console.warn('[Supabase] Unexpected load failure:', rawMsg);
      setStatus({
        supabase_connected: false,
        telegram_configured: false,
        telegram_chat_id: 'Disconnected',
        supabase_url: getSupabaseUrl(),
        node_env: import.meta.env.MODE || 'production',
      });
      setDataError(
        rawMsg
          ? `Supabase থেকে ডাটা আনতে সমস্যা হয়েছে (${rawMsg})`
          : 'Supabase থেকে ডাটা আনতে সমস্যা হয়েছে'
      );
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  // Load admin colleges via authenticated Worker endpoint
  const loadAdminColleges = useCallback(async () => {
    if (!isAdminLoggedIn) return;
    setIsLoadingAdminColleges(true);
    try {
      const list = await fetchAdminColleges(handleUnauthorized);
      setColleges(list);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'কলেজ তালিকা লোড করতে সমস্যা হয়েছে।';
      setActionBanner({ type: 'error', text: msg });
    } finally {
      setIsLoadingAdminColleges(false);
    }
  }, [isAdminLoggedIn, handleUnauthorized]);

  // Load automation & cron status via authenticated Worker endpoint
  const loadAutomationStatus = useCallback(async () => {
    if (!isAdminLoggedIn) return;
    setIsLoadingAutomation(true);
    try {
      const data = await fetchAdminAutomation(handleUnauthorized);
      setAutomationStatus(data);
    } catch {
      // Non-fatal if settings row is not initialized yet
    } finally {
      setIsLoadingAutomation(false);
    }
  }, [isAdminLoggedIn, handleUnauthorized]);

  // Load scan & health logs via authenticated Worker endpoint
  const loadScanLogs = useCallback(async () => {
    if (!isAdminLoggedIn) return;
    setIsLoadingLogs(true);
    setLogsError(null);
    try {
      const data = await fetchAdminScanLogs(handleUnauthorized);
      setScanLogs(data.logs || []);
      setCollegesHealth(data.colleges_health || []);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'স্ক্যান লগ লোড করতে সমস্যা হয়েছে।';
      setLogsError(msg);
    } finally {
      setIsLoadingLogs(false);
    }
  }, [isAdminLoggedIn, handleUnauthorized]);

  useEffect(() => {
    fetchPublicData();
  }, [fetchPublicData]);

  useEffect(() => {
    if (currentView === 'admin' && isAdminLoggedIn) {
      loadAdminColleges();
      loadAutomationStatus();
      loadScanLogs();
    }
  }, [currentView, isAdminLoggedIn, loadAdminColleges, loadAutomationStatus, loadScanLogs]);

  const handleRefreshAll = useCallback(async () => {
    await fetchPublicData();
    if (currentView === 'admin' && isAdminLoggedIn) {
      await Promise.all([loadAdminColleges(), loadAutomationStatus(), loadScanLogs()]);
    }
  }, [
    fetchPublicData,
    currentView,
    isAdminLoggedIn,
    loadAdminColleges,
    loadAutomationStatus,
    loadScanLogs,
  ]);

  const handleLoginSuccess = () => {
    setAuthNotice(null);
    setIsAdminLoggedIn(true);
    navigateView('admin');
  };

  const handleLogout = async () => {
    await signOutAdmin();
    setIsAdminLoggedIn(false);
    setAdminEmail('');
    setAuthNotice(null);
    navigateView('home');
  };

  const handleGoToAdminPanel = () => {
    if (isAdminLoggedIn) {
      navigateView('admin');
    } else {
      setIsLoginModalOpen(true);
    }
  };

  // Admin College CRUD handlers (via Worker API)
  const handleToggleActive = async (college: College) => {
    setTogglingId(college.id);
    setActionBanner(null);
    try {
      const res = await updateAdminCollege(
        college.id,
        { is_active: !college.is_active },
        handleUnauthorized
      );
      setColleges((prev) => prev.map((c) => (c.id === college.id ? res.college : c)));
      setActionBanner({
        type: 'success',
        text: `${college.name} ${res.college.is_active ? 'সক্রিয়' : 'নিষ্ক্রিয়'} করা হয়েছে।`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'স্ট্যাটাস পরিবর্তন করা যায়নি।';
      setActionBanner({ type: 'error', text: msg });
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteCollege = async (college: College) => {
    setDeletingId(college.id);
    setActionBanner(null);
    try {
      const res = await deleteAdminCollege(college.id, handleUnauthorized);
      setColleges((prev) => prev.filter((c) => c.id !== college.id));
      setNotices((prev) => prev.filter((n) => n.college_id !== college.id));
      setActionBanner({ type: 'success', text: res.message });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'কলেজ মুছে ফেলতে সমস্যা হয়েছে।';
      setActionBanner({ type: 'error', text: msg });
    } finally {
      setDeletingId(null);
    }
  };

  const handleToggleAutoScan = async () => {
    if (!automationStatus) return;
    const nextEnabled = !automationStatus.auto_scan_enabled;
    setIsTogglingAutomation(true);
    setActionBanner(null);
    try {
      const updated = await updateAdminAutomation(nextEnabled, handleUnauthorized);
      setAutomationStatus(updated);
      setActionBanner({
        type: 'success',
        text:
          updated.message ||
          (nextEnabled ? 'স্বয়ংক্রিয় ২০-মিনিট স্ক্যান চালু করা হয়েছে।' : 'স্বয়ংক্রিয় স্ক্যান বন্ধ করা হয়েছে।'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'অটো স্ক্যান সেটিং পরিবর্তন করা যায়নি।';
      setActionBanner({ type: 'error', text: msg });
    } finally {
      setIsTogglingAutomation(false);
    }
  };

  // Shared Test / Baseline Run Polling Helper (3s polling, max 3 minutes)
  const pollCollegeRun = useCallback(
    (collegeId: string, runId: string, runMode: 'test' | 'baseline') => {
      if (activePollTimersRef.current[collegeId]) {
        window.clearTimeout(activePollTimersRef.current[collegeId]);
        delete activePollTimersRef.current[collegeId];
      }

      setTestStates((prev) => ({
        ...prev,
        [collegeId]: { isRunning: true, mode: runMode, run: null, error: null },
      }));

      const startedAt = Date.now();
      const maxDurationMs = 180000;

      const pollStatus = async () => {
        try {
          const run = await fetchAdminTestRunStatus(runId, handleUnauthorized);

          if (run.status === 'success' || run.status === 'error') {
            setTestStates((prev) => ({
              ...prev,
              [collegeId]: { isRunning: false, mode: runMode, run, error: null },
            }));
            delete activePollTimersRef.current[collegeId];

            if (runMode === 'baseline' && run.status === 'success') {
              await Promise.all([fetchPublicData(), loadAdminColleges()]);
            }
            return;
          }

          if (Date.now() - startedAt >= maxDurationMs) {
            setTestStates((prev) => ({
              ...prev,
              [collegeId]: {
                isRunning: false,
                mode: runMode,
                run,
                error:
                  runMode === 'baseline'
                    ? '৩ মিনিট পার হয়ে গেছে কিন্তু বেসলাইন সিঙ্ক এখনো চলছে। কিছুক্ষণ পর রিফ্রেশ করে দেখুন।'
                    : '৩ মিনিট পার হয়ে গেছে কিন্তু টেস্ট রান শেষ হয়নি। অনুগ্রহ করে কিছুক্ষণ পর আবার টেস্ট করুন অথবা GitHub Actions লগ চেক করুন।',
              },
            }));
            delete activePollTimersRef.current[collegeId];
            return;
          }

          activePollTimersRef.current[collegeId] = window.setTimeout(pollStatus, 3000);
        } catch (pollErr: unknown) {
          const msg =
            pollErr instanceof Error ? pollErr.message : 'রানের ফলাফল জানতে সমস্যা হয়েছে।';
          setTestStates((prev) => ({
            ...prev,
            [collegeId]: { isRunning: false, mode: runMode, run: null, error: msg },
          }));
          delete activePollTimersRef.current[collegeId];
        }
      };

      activePollTimersRef.current[collegeId] = window.setTimeout(pollStatus, 3000);
    },
    [handleUnauthorized, fetchPublicData, loadAdminColleges]
  );

  const handleSaveCollege = async (payload: CollegePayload, collegeId?: string) => {
    setActionBanner(null);
    if (collegeId) {
      const res = await updateAdminCollege(collegeId, payload, handleUnauthorized);
      setColleges((prev) => prev.map((c) => (c.id === collegeId ? res.college : c)));
      setActionBanner({ type: 'success', text: res.message });
    } else {
      const res = await createAdminCollege(payload, handleUnauthorized);
      setColleges((prev) => [res.college, ...prev]);
      setActionBanner({ type: 'success', text: res.message });
      if (res.baseline_run_id) {
        pollCollegeRun(res.college.id, res.baseline_run_id, 'baseline');
      }
    }
  };

  // Test Run Trigger + 3s Polling
  const handleTestScrapeCollege = async (college: College) => {
    if (activePollTimersRef.current[college.id]) {
      window.clearTimeout(activePollTimersRef.current[college.id]);
      delete activePollTimersRef.current[college.id];
    }

    setTestStates((prev) => ({
      ...prev,
      [college.id]: { isRunning: true, mode: 'test', run: null, error: null },
    }));

    try {
      const triggerRes = await triggerAdminTestRun(college.id, handleUnauthorized);
      pollCollegeRun(college.id, triggerRes.test_run_id, 'test');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'টেস্ট রান শুরু করতে সমস্যা হয়েছে।';
      setTestStates((prev) => ({
        ...prev,
        [college.id]: { isRunning: false, mode: 'test', run: null, error: msg },
      }));
    }
  };

  // Manual 20-Notice Baseline Sync Trigger + 3s Polling
  const handleSyncCollegeBaseline = async (college: College) => {
    if (activePollTimersRef.current[college.id]) {
      window.clearTimeout(activePollTimersRef.current[college.id]);
      delete activePollTimersRef.current[college.id];
    }

    setTestStates((prev) => ({
      ...prev,
      [college.id]: { isRunning: true, mode: 'baseline', run: null, error: null },
    }));

    try {
      const triggerRes = await triggerAdminCollegeBaseline(college.id, handleUnauthorized);
      pollCollegeRun(college.id, triggerRes.test_run_id, 'baseline');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'বেসলাইন সিঙ্ক শুরু করতে সমস্যা হয়েছে।';
      setTestStates((prev) => ({
        ...prev,
        [college.id]: { isRunning: false, mode: 'baseline', run: null, error: msg },
      }));
    }
  };

  // Scan All Active Colleges Now + 3s Polling (max 3 minutes)
  const handleScanAllColleges = async () => {
    if (scanAllTimerRef.current !== null) {
      window.clearTimeout(scanAllTimerRef.current);
      scanAllTimerRef.current = null;
    }

    setScanAllState({ isRunning: true, run: null, error: null });

    try {
      const triggerRes = await triggerAdminScanAll(handleUnauthorized);
      const runId = triggerRes.test_run_id;
      const startedAt = Date.now();
      const maxDurationMs = 180000;

      const pollScanAll = async () => {
        try {
          const run = await fetchAdminTestRunStatus(runId, handleUnauthorized);

          if (run.status === 'success' || run.status === 'error') {
            setScanAllState({ isRunning: false, run, error: null });
            scanAllTimerRef.current = null;
            // হেলথ স্ট্যাটাস ও নতুন নোটিশ রিফ্রেশ করা হচ্ছে
            await handleRefreshAll();
            return;
          }

          if (Date.now() - startedAt >= maxDurationMs) {
            setScanAllState({
              isRunning: false,
              run,
              error:
                '৩ মিনিট পার হয়ে গেছে কিন্তু স্ক্যান এখনো চলছে। কিছুক্ষণ পর রিফ্রেশ করে দেখুন।',
            });
            scanAllTimerRef.current = null;
            return;
          }

          scanAllTimerRef.current = window.setTimeout(pollScanAll, 3000);
        } catch (pollErr: unknown) {
          const msg =
            pollErr instanceof Error ? pollErr.message : 'স্ক্যানের ফলাফল জানতে সমস্যা হয়েছে।';
          setScanAllState({ isRunning: false, run: null, error: msg });
          scanAllTimerRef.current = null;
        }
      };

      scanAllTimerRef.current = window.setTimeout(pollScanAll, 3000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'সব কলেজ স্ক্যান শুরু করতে সমস্যা হয়েছে।';
      setScanAllState({ isRunning: false, run: null, error: msg });
    }
  };

  // Telegram Settings, Test & Daily Digest handlers (via Worker API)
  const handleLoadTelegramSettings = useCallback(
    () => fetchAdminSettings(handleUnauthorized),
    [handleUnauthorized]
  );

  const handleSaveTelegramSettings = useCallback(
    (payload: {
      telegram_bot_token?: string;
      telegram_chat_id: string;
      telegram_thread_id?: number | null;
    }) => saveAdminSettings(payload, handleUnauthorized),
    [handleUnauthorized]
  );

  const handleSendTelegramTest = useCallback(
    (payload?: string | { message?: string; chat_id?: string; thread_id?: number | null }) =>
      sendAdminTelegramTest(payload, handleUnauthorized),
    [handleUnauthorized]
  );

  const handleVerifyBotToken = useCallback(
    (botToken?: string) => verifyAdminTelegramBot(botToken, handleUnauthorized),
    [handleUnauthorized]
  );

  const handleSendDailyDigest = useCallback(
    () => sendAdminDailyDigest(handleUnauthorized),
    [handleUnauthorized]
  );

  const handleSendBroadcast = useCallback(
    (payload: AdminBroadcastPayload) => sendAdminBroadcast(payload, handleUnauthorized),
    [handleUnauthorized]
  );

  const handleLoadWebhookStatus = useCallback(
    () => fetchAdminTelegramWebhook(handleUnauthorized),
    [handleUnauthorized]
  );

  const handleRegisterWebhook = useCallback(
    () => registerAdminTelegramWebhook(handleUnauthorized),
    [handleUnauthorized]
  );

  // Render Public Home View
  if (currentView === 'home') {
    return (
      <>
        <HomePage
          colleges={colleges}
          notices={notices}
          onOpenAdminLogin={() => setIsLoginModalOpen(true)}
          onRefreshNotices={fetchPublicData}
          isRefreshing={isLoadingData}
          dataError={dataError}
          isAdminLoggedIn={isAdminLoggedIn}
          onGoToAdminPanel={handleGoToAdminPanel}
        />

        <AdminLoginModal
          isOpen={isLoginModalOpen}
          onClose={() => setIsLoginModalOpen(false)}
          onLoginSuccess={handleLoginSuccess}
        />
        <OfflineIndicator />
      </>
    );
  }

  // Render full-page Admin Login screen when visiting /admin without an active Supabase session
  if (!isAuthReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 text-xs font-semibold text-slate-600">
        এডমিন সেশন যাচাই করা হচ্ছে...
      </div>
    );
  }

  if (!isAdminLoggedIn) {
    return (
      <>
        <AdminLoginModal
          variant="page"
          isOpen={true}
          onClose={() => navigateView('home')}
          onLoginSuccess={handleLoginSuccess}
          initialMessage={authNotice}
          onBackToHome={() => navigateView('home')}
        />
        <OfflineIndicator />
      </>
    );
  }

  // Render Authenticated Admin Panel View
  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 font-sans antialiased selection:bg-emerald-100 selection:text-emerald-900">
      <Header
        status={status}
        onRefreshStatus={handleRefreshAll}
        isRefreshing={isLoadingData || isLoadingAdminColleges}
        onGoToHome={() => navigateView('home')}
        onLogout={handleLogout}
        adminUser={{ username: adminEmail || 'Admin', role: 'administrator', name: 'এডমিন' }}
      />

      <main className="w-full max-w-7xl mx-auto px-2 sm:px-6 lg:px-8 py-3 sm:py-6">
        {dataError && (
          <div
            role="alert"
            className="mb-4 bg-rose-50 border border-rose-300 text-rose-900 rounded-xl p-3.5 sm:p-4 text-xs sm:text-sm font-semibold flex items-start space-x-2.5 shadow-xs"
          >
            <AlertTriangle className="w-4 h-4 sm:w-5 sm:h-5 text-rose-600 shrink-0 mt-0.5" />
            <span>{dataError}</span>
          </div>
        )}

        {actionBanner && (
          <div
            role="status"
            className={`mb-4 rounded-xl p-3 sm:p-3.5 text-xs sm:text-sm font-semibold flex items-center justify-between gap-2 border shadow-xs ${
              actionBanner.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-rose-50 border-rose-200 text-rose-900'
            }`}
          >
            <div className="flex items-center space-x-2">
              {actionBanner.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              )}
              <span>{actionBanner.text}</span>
            </div>
            <button
              onClick={() => setActionBanner(null)}
              className="text-xs font-bold opacity-70 hover:opacity-100 px-2 py-0.5 cursor-pointer"
            >
              ✕
            </button>
          </div>
        )}

        <StatsCards colleges={colleges} notices={notices} />

        {/* Navigation Tabs */}
        <div className="flex border-b border-slate-200 mb-4 sm:mb-6 overflow-x-auto scrollbar-none bg-white rounded-xl p-1 shadow-xs border">
          <button
            onClick={() => setActiveTab('colleges')}
            className={`flex items-center space-x-1.5 sm:space-x-2 px-3.5 sm:px-5 py-2.5 sm:py-3 text-xs font-bold rounded-lg transition-all cursor-pointer whitespace-nowrap flex-1 justify-center ${
              activeTab === 'colleges'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <Building2 className="w-4 h-4 shrink-0" />
            <span>কলেজ তালিকা ({colleges.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('notices')}
            className={`flex items-center space-x-1.5 sm:space-x-2 px-3.5 sm:px-5 py-2.5 sm:py-3 text-xs font-bold rounded-lg transition-all cursor-pointer whitespace-nowrap flex-1 justify-center ${
              activeTab === 'notices'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <Layers className="w-4 h-4 shrink-0" />
            <span>নোটিশ তালিকা ({notices.length})</span>
          </button>

          <button
            onClick={() => {
              setActiveTab('logs');
              loadScanLogs();
            }}
            className={`flex items-center space-x-1.5 sm:space-x-2 px-3.5 sm:px-5 py-2.5 sm:py-3 text-xs font-bold rounded-lg transition-all cursor-pointer whitespace-nowrap flex-1 justify-center ${
              activeTab === 'logs'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <Activity className="w-4 h-4 shrink-0" />
            <span>হেলথ ও স্ক্যান লগ</span>
          </button>

          <button
            onClick={() => setActiveTab('telegram')}
            className={`flex items-center space-x-1.5 sm:space-x-2 px-3.5 sm:px-5 py-2.5 sm:py-3 text-xs font-bold rounded-lg transition-all cursor-pointer whitespace-nowrap flex-1 justify-center ${
              activeTab === 'telegram'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            <Send className="w-4 h-4 shrink-0" />
            <span>টেলিগ্রাম সেটিংস ও টেস্ট</span>
          </button>
        </div>

        {/* Tab Views */}
        {activeTab === 'colleges' && (
          <CollegeList
            colleges={colleges}
            isLoadingColleges={isLoadingAdminColleges}
            togglingId={togglingId}
            deletingId={deletingId}
            testStates={testStates}
            scanAllState={scanAllState}
            automationStatus={automationStatus}
            isLoadingAutomation={isLoadingAutomation}
            isTogglingAutomation={isTogglingAutomation}
            onToggleAutoScan={handleToggleAutoScan}
            onScanAllColleges={handleScanAllColleges}
            onToggleActive={handleToggleActive}
            onEditCollege={(college) => {
              setEditingCollege(college);
              setIsCollegeModalOpen(true);
            }}
            onDeleteCollege={handleDeleteCollege}
            onOpenAddModal={() => {
              setEditingCollege(null);
              setIsCollegeModalOpen(true);
            }}
            onTestScrapeCollege={handleTestScrapeCollege}
            onSyncCollegeBaseline={handleSyncCollegeBaseline}
          />
        )}

        {activeTab === 'notices' && <NoticeHistory notices={notices} colleges={colleges} />}

        {activeTab === 'logs' && (
          <ScanLogsTab
            logs={scanLogs}
            collegesHealth={collegesHealth.length > 0 ? collegesHealth : colleges}
            isLoading={isLoadingLogs}
            error={logsError}
            onRefreshLogs={loadScanLogs}
          />
        )}

        {activeTab === 'telegram' && (
          <TelegramTester
            onLoadSettings={handleLoadTelegramSettings}
            onSaveSettings={handleSaveTelegramSettings}
            onTestTelegram={handleSendTelegramTest}
            onVerifyBotToken={handleVerifyBotToken}
            onSendDailyDigest={handleSendDailyDigest}
            onSendBroadcast={handleSendBroadcast}
            onLoadWebhookStatus={handleLoadWebhookStatus}
            onRegisterWebhook={handleRegisterWebhook}
          />
        )}
      </main>

      <AddCollegeModal
        isOpen={isCollegeModalOpen}
        editingCollege={editingCollege}
        onClose={() => {
          setIsCollegeModalOpen(false);
          setEditingCollege(null);
        }}
        onSaveCollege={handleSaveCollege}
      />
      <OfflineIndicator />
    </div>
  );
}
