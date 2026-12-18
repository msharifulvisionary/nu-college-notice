import React, { useState } from 'react';
import { Download, Smartphone, Share, PlusSquare, MoreVertical, Monitor, X, CheckCircle2 } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  compact?: boolean;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ compact = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuideModal, setShowGuideModal] = useState(false);

  // অ্যাপ ইতিমধ্যে স্ট্যান্ডঅ্যালোন PWA হিসেবে ইনস্টল থাকলে বাটন দেখানোর প্রয়োজন নেই
  if (isInstalled) {
    return null;
  }

  const handleInstallClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (!accepted) {
        return;
      }
      return;
    }
    setShowGuideModal(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleInstallClick}
        className={`inline-flex items-center space-x-1.5 font-bold rounded-xl border transition-all cursor-pointer whitespace-nowrap shrink-0 ${
          compact
            ? 'px-2.5 sm:px-3 py-1.5 text-xs bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-200'
            : 'px-3 sm:px-3.5 py-2 text-xs bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-200 shadow-2xs'
        }`}
        title="notice ওয়েব অ্যাপ হিসেবে ফোনে বা কম্পিউটারে ইনস্টল করুন"
      >
        <Download className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        <span className={compact ? 'hidden sm:inline' : ''}>অ্যাপ ইনস্টল</span>
      </button>

      {showGuideModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-install-modal-title"
          onClick={() => setShowGuideModal(false)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center space-x-3">
                <img
                  src="/pwa-192x192.png"
                  alt="notice app icon"
                  className="w-12 h-12 rounded-2xl shadow-md shrink-0"
                />
                <div>
                  <h2
                    id="pwa-install-modal-title"
                    className="text-base font-extrabold text-slate-900 leading-tight"
                  >
                    notice অ্যাপ ইনস্টল করুন
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5 font-medium">
                    হোম স্ক্রিনে আইকন যুক্ত করে দ্রুত ও অফলাইনে নোটিশ দেখুন
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                aria-label="বন্ধ করুন"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Platform Instructions */}
            {isIOS ? (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3 text-xs text-slate-700">
                <div className="flex items-center space-x-2 font-bold text-slate-900">
                  <Smartphone className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>iPhone / iPad (Safari) থেকে ইনস্টল করার নিয়ম:</span>
                </div>
                <ol className="space-y-2.5 list-decimal list-inside font-medium leading-relaxed">
                  <li className="flex items-start gap-2">
                    <Share className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>
                      Safari ব্রাউজারের নিচে থাকা <strong className="text-slate-900">Share</strong> বাটনে ট্যাপ করুন।
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <PlusSquare className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>
                      স্ক্রল করে <strong className="text-slate-900">&ldquo;Add to Home Screen&rdquo;</strong> অপশনটি সিলেক্ট করুন।
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    <span>
                      উপরের ডানদিকে <strong className="text-slate-900">Add</strong> চাপলেই <strong className="text-emerald-700">notice</strong> অ্যাপ ইনস্টল হয়ে যাবে।
                    </span>
                  </li>
                </ol>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2 text-xs text-slate-700">
                  <div className="flex items-center space-x-2 font-bold text-slate-900">
                    <Smartphone className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>Android (Chrome / Edge) মোবাইল:</span>
                  </div>
                  <p className="font-medium leading-relaxed flex items-start gap-1.5">
                    <MoreVertical className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                    <span>
                      ব্রাউজারের উপরের ডানদিকে <strong className="text-slate-900">⋮ মেনু</strong> খুলে{' '}
                      <strong className="text-emerald-700">&ldquo;Install app&rdquo;</strong> বা{' '}
                      <strong className="text-emerald-700">&ldquo;Add to Home screen&rdquo;</strong> চাপুন।
                    </span>
                  </p>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2 text-xs text-slate-700">
                  <div className="flex items-center space-x-2 font-bold text-slate-900">
                    <Monitor className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>কম্পিউটার (Chrome / Edge):</span>
                  </div>
                  <p className="font-medium leading-relaxed">
                    অ্যাড্রেস বারের ডান প্রান্তে থাকা <strong className="text-emerald-700">Install notice</strong> আইকন অথবা ব্রাউজার মেনু থেকে <strong className="text-slate-900">Install page as app</strong> সিলেক্ট করুন।
                  </p>
                </div>
              </div>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl transition-colors cursor-pointer"
              >
                বুঝেছি
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
