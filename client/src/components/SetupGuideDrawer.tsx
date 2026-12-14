import React, { useState, useEffect } from 'react';
import {
  BookOpen,
  X,
  ExternalLink,
  Copy,
  Check,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Wrench,
  RotateCcw,
  ArrowRight,
  Play
} from 'lucide-react';
import {
  INTEGRATION_GUIDES,
  type IntegrationGuideId,
  type GuideCopyItem
} from '../data/integrationGuides';
import { api, getApiBase } from '../api';

interface IntegrationUrlsMap {
  baseOrigin: string;
  youtubeRedirectUri: string;
  instagramRedirectUri: string;
  gmailRedirectUri?: string;
  outlookRedirectUri?: string;
  instagramWebhookUrl: string;
  whatsappWebhookUrl: string;
  vapiWebhookUrl: string;
  retellWebhookUrl: string;
  omnidimensionWebhookUrl: string;
}

const PROGRESS_STORAGE_KEY = 'sm_setup_guide_progress_v1';

function buildFallbackUrls(): IntegrationUrlsMap {
  const apiBase = getApiBase();
  let baseOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  if (apiBase.startsWith('http')) {
    baseOrigin = apiBase.replace(/\/api\/?$/, '');
  }
  return {
    baseOrigin,
    youtubeRedirectUri: `${baseOrigin}/api/auth/youtube/callback`,
    instagramRedirectUri: `${baseOrigin}/api/auth/instagram/callback`,
    gmailRedirectUri: `${baseOrigin}/api/auth/gmail/callback`,
    outlookRedirectUri: `${baseOrigin}/api/auth/outlook/callback`,
    instagramWebhookUrl: `${baseOrigin}/api/instagram/webhook`,
    whatsappWebhookUrl: `${baseOrigin}/api/whatsapp/webhook`,
    vapiWebhookUrl: `${baseOrigin}/api/calling/webhook/vapi`,
    retellWebhookUrl: `${baseOrigin}/api/calling/webhook/retell`,
    omnidimensionWebhookUrl: `${baseOrigin}/api/calling/webhook/omnidimension`
  };
}

interface HowToConnectButtonProps {
  onClick: () => void;
  label?: string;
  className?: string;
}

export const HowToConnectButton: React.FC<HowToConnectButtonProps> = ({
  onClick,
  label = 'How to Connect?',
  className = ''
}) => (
  <button
    type="button"
    onClick={onClick}
    title="Open step-by-step setup guide"
    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200/80 rounded-lg transition-colors shrink-0 ${className}`}
  >
    <BookOpen className="w-3 h-3 text-indigo-600" />
    <span>{label}</span>
  </button>
);

interface SetupGuideDrawerProps {
  guideId: IntegrationGuideId | null;
  onClose: () => void;
  onTestComplete?: (guideId: IntegrationGuideId, result: { success: boolean; message: string }) => void;
}

export const SetupGuideDrawer: React.FC<SetupGuideDrawerProps> = ({
  guideId,
  onClose,
  onTestComplete
}) => {
  const [urls, setUrls] = useState<IntegrationUrlsMap>(() => buildFallbackUrls());
  const [completedSteps, setCompletedSteps] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem(PROGRESS_STORAGE_KEY);
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResultByGuide, setTestResultByGuide] = useState<Record<string, { success: boolean; message: string }>>({});
  const [troubleshootingOpenForGuide, setTroubleshootingOpenForGuide] = useState<string | null>(null);

  // Resolve real dynamic backend URLs when drawer opens
  useEffect(() => {
    if (!guideId) return;

    let active = true;
    api
      .getIntegrationUrls()
      .then((res) => {
        if (active && res && res.baseOrigin) {
          setUrls(res);
        }
      })
      .catch(() => {
        if (active) setUrls(buildFallbackUrls());
      });

    return () => {
      active = false;
    };
  }, [guideId]);

  // Close on Escape key
  useEffect(() => {
    if (!guideId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [guideId, onClose]);

  if (!guideId) return null;
  const guide = INTEGRATION_GUIDES[guideId];
  if (!guide) return null;

  const testResult = testResultByGuide[guide.id] || null;
  const showTroubleshooting = troubleshootingOpenForGuide === guide.id;

  const totalSteps = guide.steps.length;
  const completedCount = guide.steps.filter((s) => completedSteps[s.id]).length;
  const progressPct = totalSteps > 0 ? Math.round((completedCount / totalSteps) * 100) : 0;

  const toggleStep = (stepId: string) => {
    setCompletedSteps((prev) => {
      const next = { ...prev, [stepId]: !prev[stepId] };
      try {
        localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const resetProgress = () => {
    setCompletedSteps((prev) => {
      const next = { ...prev };
      guide.steps.forEach((s) => {
        delete next[s.id];
      });
      try {
        localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const resolveCopyValue = (item: GuideCopyItem): string => {
    if (item.dynamicUrlKey) {
      return urls[item.dynamicUrlKey] || '';
    }
    return item.value || '';
  };

  const handleCopy = (val: string, key: string) => {
    if (!val) return;
    navigator.clipboard.writeText(val);
    setCopiedId(key);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleRunTest = async () => {
    setTesting(true);
    setTestResultByGuide((prev) => {
      const next = { ...prev };
      delete next[guide.id];
      return next;
    });
    try {
      const res = await api.testIntegration(guide.id);
      const normalized = {
        success: Boolean(res?.success),
        message: res?.message || res?.error || (res?.success ? 'Connection verified.' : 'Connection check failed.')
      };
      setTestResultByGuide((prev) => ({ ...prev, [guide.id]: normalized }));
      onTestComplete?.(guide.id, normalized);
    } catch (err: any) {
      const normalized = {
        success: false,
        message: err?.message || 'Unable to reach backend connection test endpoint.'
      };
      setTestResultByGuide((prev) => ({ ...prev, [guide.id]: normalized }));
      onTestComplete?.(guide.id, normalized);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex justify-end animate-in fade-in duration-150"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="w-full max-w-xl bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 bg-slate-50/70 space-y-3 shrink-0">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className={`w-9 h-9 rounded-xl ${guide.accentBg} ${guide.accentText} flex items-center justify-center shrink-0 mt-0.5`}>
                <BookOpen className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center flex-wrap gap-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    {guide.category}
                  </span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${guide.accentBg} ${guide.accentText}`}>
                    {guide.badge}
                  </span>
                </div>
                <h3 className="text-base font-bold text-slate-900 mt-0.5">{guide.name}</h3>
                <p className="text-xs text-slate-500 mt-0.5 leading-snug">{guide.tagline}</p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-lg transition"
              title="Close guide"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Official Links */}
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={guide.dashboardUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-2xs transition"
            >
              <span>{guide.dashboardLabel}</span>
              <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href={guide.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl transition"
            >
              <BookOpen className="w-3 h-3 text-slate-500" />
              <span>{guide.docsLabel}</span>
              <ExternalLink className="w-3 h-3 text-slate-400" />
            </a>
          </div>

          {/* Step Progress Bar */}
          <div className="pt-1 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-slate-700">
                Setup Progress: <span className="text-indigo-700">{completedCount}/{totalSteps} Steps</span>
              </span>
              {completedCount > 0 && (
                <button
                  type="button"
                  onClick={resetProgress}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-600"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset
                </button>
              )}
            </div>
            <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-indigo-600 transition-all duration-300 rounded-full"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        </div>

        {/* Scrollable Steps Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {guide.permissions && guide.permissions.length > 0 && (
            <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-xl space-y-1.5">
              <div className="text-[11px] font-bold text-slate-700">Required Scopes / Permissions</div>
              <div className="flex flex-wrap gap-1.5">
                {guide.permissions.map((perm) => (
                  <code
                    key={perm}
                    className="px-2 py-0.5 text-[10px] font-mono bg-white border border-slate-200 text-slate-700 rounded-md"
                  >
                    {perm}
                  </code>
                ))}
              </div>
            </div>
          )}

          {/* Step Cards */}
          <div className="space-y-3">
            {guide.steps.map((step, idx) => {
              const isDone = Boolean(completedSteps[step.id]);
              return (
                <div
                  key={step.id}
                  className={`rounded-2xl border p-4 transition ${
                    isDone
                      ? 'bg-emerald-50/40 border-emerald-200/80'
                      : 'bg-white border-slate-200/90 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      onClick={() => toggleStep(step.id)}
                      aria-label={`Mark ${step.title} as ${isDone ? 'incomplete' : 'complete'}`}
                      className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition ${
                        isDone
                          ? 'bg-emerald-600 border-emerald-600 text-white'
                          : 'bg-white border-slate-300 hover:border-indigo-500'
                      }`}
                    >
                      {isDone && <Check className="w-3.5 h-3.5" />}
                    </button>

                    <div className="flex-1 min-w-0 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-600">
                          {step.phase}
                        </span>
                        <span className="text-[10px] font-mono text-slate-400">
                          {idx + 1}/{totalSteps}
                        </span>
                      </div>

                      <h4 className={`text-xs font-bold ${isDone ? 'text-slate-500 line-through' : 'text-slate-900'}`}>
                        {step.title}
                      </h4>

                      <p className="text-xs text-slate-600 leading-relaxed">{step.summary}</p>

                      {step.bullets.length > 0 && (
                        <ul className="space-y-1 text-[11px] text-slate-600 list-disc pl-4 leading-relaxed">
                          {step.bullets.map((b, bIdx) => (
                            <li key={bIdx}>{b}</li>
                          ))}
                        </ul>
                      )}

                      {/* Target SocialManager Fields */}
                      {step.targetFields && step.targetFields.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="text-[10px] font-semibold text-slate-500 inline-flex items-center gap-1">
                            <ArrowRight className="w-3 h-3 text-indigo-500" />
                            Enter in:
                          </span>
                          {step.targetFields.map((field) => (
                            <span
                              key={field}
                              className="px-2 py-0.5 text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200/70 rounded-md"
                            >
                              {field}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Copyable Dynamic URLs / Commands */}
                      {step.copyItems && step.copyItems.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {step.copyItems.map((item, cIdx) => {
                            const val = resolveCopyValue(item);
                            const key = `${step.id}_copy_${cIdx}`;
                            return (
                              <div
                                key={key}
                                className="p-2.5 bg-slate-50 border border-slate-200/80 rounded-xl space-y-1"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-[10px] font-semibold text-slate-600">
                                    {item.label}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => handleCopy(val, key)}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 bg-white hover:bg-indigo-50 border border-slate-200 rounded-md transition shrink-0"
                                  >
                                    {copiedId === key ? (
                                      <>
                                        <Check className="w-3 h-3 text-emerald-600" />
                                        <span className="text-emerald-700">Copied</span>
                                      </>
                                    ) : (
                                      <>
                                        <Copy className="w-3 h-3 text-slate-400" />
                                        <span>Copy</span>
                                      </>
                                    )}
                                  </button>
                                </div>
                                <code className="block text-[11px] font-mono text-slate-800 break-all select-all">
                                  {val}
                                </code>
                                {item.hint && (
                                  <p className="text-[10px] text-slate-400">{item.hint}</p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Transparent Verification Note */}
                      {step.verificationNote && (
                        <div className="p-2 bg-amber-50/70 border border-amber-200/70 rounded-lg flex items-start gap-1.5 text-[10px] text-amber-800">
                          <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                          <span>{step.verificationNote}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Video Tutorial Card */}
          {guide.videoTutorial && (
            <div
              data-testid="guide-video-tutorial-card"
              className="rounded-2xl border border-indigo-200/80 bg-indigo-50/50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
                  <Play className="w-4 h-4 fill-indigo-600/20" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-900 leading-snug">
                    {guide.videoTutorial.title}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Step-by-step video walkthrough (opens in a new tab).
                  </p>
                </div>
              </div>

              <a
                href={guide.videoTutorial.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-2xs transition shrink-0 w-full sm:w-auto"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>{guide.videoTutorial.buttonLabel}</span>
                <ExternalLink className="w-3 h-3 opacity-85" />
              </a>
            </div>
          )}

          {/* Troubleshooting Accordion */}
          {guide.troubleshooting.length > 0 && (
            <div className="border border-slate-200 rounded-2xl overflow-hidden bg-slate-50/50">
              <button
                type="button"
                onClick={() => setTroubleshootingOpenForGuide(showTroubleshooting ? null : guide.id)}
                className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-700 hover:bg-slate-100/70 transition"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Wrench className="w-3.5 h-3.5 text-slate-500" />
                  Common Connection Troubleshooting ({guide.troubleshooting.length})
                </span>
                <span className="text-[11px] text-indigo-600">
                  {showTroubleshooting ? 'Hide' : 'Show'}
                </span>
              </button>
              {showTroubleshooting && (
                <div className="px-4 pb-4 space-y-2.5 border-t border-slate-200/70 pt-3 bg-white">
                  {guide.troubleshooting.map((item, idx) => (
                    <div key={idx} className="text-[11px] space-y-0.5">
                      <div className="font-semibold text-rose-700">• {item.issue}</div>
                      <div className="text-slate-600 pl-2.5">{item.fix}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sticky Footer: Live Test Connection */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/90 space-y-3 shrink-0">
          {testResult && (
            <div
              className={`p-3 rounded-xl text-xs flex items-start gap-2 border ${
                testResult.success
                  ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                  : 'bg-rose-50 text-rose-900 border-rose-200'
              }`}
            >
              {testResult.success ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              )}
              <span className="leading-snug">{testResult.message}</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 bg-white border border-slate-200 hover:bg-slate-100 rounded-xl transition"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleRunTest}
              disabled={testing}
              className="flex-1 sm:flex-none px-5 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs flex items-center justify-center gap-1.5 transition disabled:opacity-60"
            >
              {testing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>{testing ? 'Testing Live Connection...' : guide.testButtonLabel}</span>
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
