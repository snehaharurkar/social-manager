import React, { useEffect, useState, useCallback } from 'react';
import {
  Rocket,
  Play,
  Pause,
  RotateCcw,
  XCircle,
  CheckCircle2,
  ShieldAlert,
  Clock,
  Activity,
  FileText,
  Sparkles,
  GitBranch,
  RefreshCw,
  AlertTriangle
} from 'lucide-react';
import { api } from '../api';
import type { MissionRecord, MissionDetailsResponse, MissionExecutionMode } from '../types';

const STATUS_BADGE: Record<string, string> = {
  SUBMITTED: 'bg-slate-100 text-slate-700 border-slate-200',
  PLANNING: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  PLAN_READY: 'bg-sky-50 text-sky-700 border-sky-200',
  APPROVAL_PENDING: 'bg-amber-50 text-amber-800 border-amber-300',
  EXECUTING: 'bg-blue-50 text-blue-700 border-blue-200',
  VERIFYING: 'bg-violet-50 text-violet-700 border-violet-200',
  COMPLETED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PAUSED: 'bg-slate-100 text-slate-700 border-slate-300',
  WAITING_FOR_INPUT: 'bg-amber-50 text-amber-700 border-amber-200',
  FAILED: 'bg-rose-50 text-rose-700 border-rose-200',
  CANCELLED: 'bg-slate-100 text-slate-500 border-slate-200',
  NEEDS_ATTENTION: 'bg-orange-50 text-orange-800 border-orange-300'
};

const ACTIVE_STATUSES = new Set(['SUBMITTED', 'PLANNING', 'PLAN_READY', 'EXECUTING', 'VERIFYING']);

function formatMissionError(rawError?: string | null): string {
  const text = String(rawError || '').trim();
  if (!text) return '';
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && parsed.length > 0 && (parsed[0]?.path || parsed[0]?.message || parsed[0]?.code)) {
        const readable = parsed.slice(0, 3).map((issue: any) => {
          const field = Array.isArray(issue?.path) && issue.path.length > 0 ? issue.path.join('.') : 'plan';
          if (issue?.code === 'invalid_type' && /received undefined/i.test(String(issue?.message || ''))) {
            return `missing required field "${field}"`;
          }
          return `${field}: ${issue?.message || 'invalid value'}`;
        });
        return `Mission planning failed (${readable.join('; ')}). Click "Replan Remaining Tasks" to retry.`;
      }
    } catch {}
  }
  return text;
}

export const MissionsView: React.FC = () => {
  const [missions, setMissions] = useState<MissionRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [details, setDetails] = useState<MissionDetailsResponse | null>(null);
  const [objective, setObjective] = useState('');
  const [executionMode, setExecutionMode] = useState<MissionExecutionMode>('AUTONOMOUS');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [replanNotes, setReplanNotes] = useState('');
  const [answerText, setAnswerText] = useState('');

  const loadMissions = useCallback(async () => {
    try {
      const list = await api.getMissions();
      setMissions(list);
      if (!selectedId && list.length > 0) {
        setSelectedId(list[0].id);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load missions');
    } finally {
      setLoading(false);
    }
  }, [selectedId]);

  const loadDetails = useCallback(async (id: string) => {
    try {
      const data = await api.getMissionDetails(id);
      if (data?.mission) {
        setDetails(data);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load mission details');
    }
  }, []);

  useEffect(() => {
    loadMissions();
  }, [loadMissions]);

  useEffect(() => {
    if (selectedId) {
      loadDetails(selectedId);
    }
  }, [selectedId, loadDetails]);

  useEffect(() => {
    const activeMission = details?.mission;
    const hasActive =
      (activeMission && ACTIVE_STATUSES.has(activeMission.status)) ||
      missions.some((m) => ACTIVE_STATUSES.has(m.status));
    if (!hasActive) return;

    const timer = setInterval(() => {
      loadMissions();
      if (selectedId) loadDetails(selectedId);
    }, 2500);
    return () => clearInterval(timer);
  }, [details?.mission, missions, selectedId, loadMissions, loadDetails]);

  const handleLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (objective.trim().length < 8) {
      setErrorMsg('Please describe your mission objective (at least 8 characters).');
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await api.createMission({
        objective: objective.trim(),
        executionMode
      });
      setObjective('');
      await loadMissions();
      if (res?.mission?.id) {
        setSelectedId(res.mission.id);
        setDetails(res);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to launch mission');
    } finally {
      setSubmitting(false);
    }
  };

  const runLifecycleAction = async (fn: () => Promise<any>) => {
    if (!selectedId) return;
    setActionBusy(true);
    setErrorMsg(null);
    try {
      const res = await fn();
      if (res?.mission) setDetails(res);
      await loadMissions();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Mission control action failed');
    } finally {
      setActionBusy(false);
    }
  };

  const mission = details?.mission;
  const tasks = details?.tasks || [];
  const events = details?.events || [];

  return (
    <div className="space-y-6">
      {/* Objective Composer */}
      <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center shadow-sm">
              <Rocket className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">Autonomous Mission Control</h2>
              <p className="text-xs text-slate-500">
                Submit business objectives — planned into a persistent DAG, verified via the Tool Gateway, and checkpointed in PostgreSQL.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              loadMissions();
              if (selectedId) loadDetails(selectedId);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        <form onSubmit={handleLaunch} className="space-y-3">
          <textarea
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
            rows={2}
            placeholder="e.g. Analyze my connected social channels, identify recent customer enquiries, prepare suitable responses and create a weekly performance report."
            className="w-full rounded-xl border border-slate-300 px-4 py-3 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-600">Execution Mode:</span>
              <select
                value={executionMode}
                onChange={(e) => setExecutionMode(e.target.value as MissionExecutionMode)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white"
              >
                <option value="AUTONOMOUS">Autonomous (safe reads auto-run; outbound actions require approval)</option>
                <option value="APPROVAL_REQUIRED">Approval Required (review full plan before execution)</option>
                <option value="DRY_RUN">Dry Run (simulate tool calls without external side effects)</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-60 transition"
            >
              <Sparkles className="w-4 h-4" />
              {submitting ? 'Launching Mission...' : 'Launch Mission'}
            </button>
          </div>
        </form>

        {errorMsg && (
          <div className="mt-3 flex items-center gap-2 rounded-xl bg-rose-50 border border-rose-200 px-4 py-2.5 text-xs text-rose-700">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{formatMissionError(errorMsg)}</span>
          </div>
        )}
      </div>

      {/* Mission Workspace Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Mission Queue Sidebar */}
        <div className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 p-4 shadow-sm space-y-3 h-fit">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-bold text-slate-800">Missions ({missions.length})</h3>
          </div>
          {loading ? (
            <p className="text-xs text-slate-400 px-2 py-4">Loading missions...</p>
          ) : missions.length === 0 ? (
            <p className="text-xs text-slate-500 px-2 py-6 text-center">
              No missions yet. Enter an objective above to start.
            </p>
          ) : (
            <div className="space-y-2 max-h-[620px] overflow-y-auto pr-1">
              {missions.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setSelectedId(m.id)}
                  className={`w-full text-left p-3 rounded-xl border transition ${
                    selectedId === m.id
                      ? 'border-indigo-400 bg-indigo-50/50 ring-1 ring-indigo-200'
                      : 'border-slate-200 hover:border-slate-300 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${STATUS_BADGE[m.status] || 'bg-slate-100 text-slate-700'}`}>
                      {m.status}
                    </span>
                    <span className="text-[10px] font-medium text-slate-400">{m.execution_mode}</span>
                  </div>
                  <p className="text-xs font-semibold text-slate-900 line-clamp-2">{m.title}</p>
                  {m.taskSummary && m.taskSummary.total_tasks > 0 && (
                    <p className="text-[11px] text-slate-500 mt-1">
                      {m.taskSummary.completed_tasks}/{m.taskSummary.total_tasks} tasks completed
                      {m.taskSummary.approval_tasks > 0 ? ` • ${m.taskSummary.approval_tasks} pending approval` : ''}
                    </p>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Mission Detail Pane */}
        <div className="lg:col-span-8 space-y-5">
          {!mission ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center text-sm text-slate-500">
              Select a mission from the left panel to inspect its task DAG, approvals, timeline, and verified report.
            </div>
          ) : (
            <>
              {/* Header & Controls */}
              <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-1 flex-1 min-w-[240px]">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border ${STATUS_BADGE[mission.status] || ''}`}>
                        {mission.status}
                      </span>
                      <span className="text-xs font-medium text-slate-500">{mission.execution_mode}</span>
                      {mission.replan_count > 0 && (
                        <span className="text-xs font-medium text-indigo-600">Replan #{mission.replan_count}</span>
                      )}
                    </div>
                    <h3 className="text-base font-bold text-slate-900">{mission.title}</h3>
                    <p className="text-xs text-slate-600">{mission.objective}</p>
                  </div>

                  {/* Lifecycle Controls */}
                  <div className="flex flex-wrap items-center gap-2">
                    {mission.status === 'APPROVAL_PENDING' && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => runLifecycleAction(() => api.approveMissionPlan(mission.id))}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 disabled:opacity-60"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        Approve Pending Actions
                      </button>
                    )}
                    {['EXECUTING', 'PLAN_READY', 'APPROVAL_PENDING'].includes(mission.status) && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => runLifecycleAction(() => api.pauseMission(mission.id))}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        Pause
                      </button>
                    )}
                    {(mission.status === 'PAUSED' || mission.status === 'NEEDS_ATTENTION') && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => runLifecycleAction(() => api.resumeMission(mission.id))}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Resume
                      </button>
                    )}
                    {!['COMPLETED', 'CANCELLED', 'FAILED'].includes(mission.status) && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => runLifecycleAction(() => api.cancelMission(mission.id))}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-rose-200 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Cancel
                      </button>
                    )}
                  </div>
                </div>

                {mission.error_message && (
                  <div className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700">
                    {formatMissionError(mission.error_message)}
                  </div>
                )}

                {mission.status === 'WAITING_FOR_INPUT' && (
                  <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 space-y-2">
                    <p className="text-xs font-bold text-amber-900">Clarification Required</p>
                    {(mission.questions || []).map((q, idx) => (
                      <p key={idx} className="text-xs text-amber-800">• {q}</p>
                    ))}
                    <div className="flex gap-2 pt-1">
                      <input
                        type="text"
                        value={answerText}
                        onChange={(e) => setAnswerText(e.target.value)}
                        placeholder="Provide requested details..."
                        className="flex-1 rounded-lg border border-amber-300 px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={actionBusy || !answerText.trim()}
                        onClick={() =>
                          runLifecycleAction(async () => {
                            const res = await api.submitMissionInput(mission.id, { clarification: answerText.trim() });
                            setAnswerText('');
                            return res;
                          })
                        }
                        className="px-3 py-1.5 rounded-lg bg-amber-700 text-white text-xs font-semibold"
                      >
                        Submit & Continue
                      </button>
                    </div>
                  </div>
                )}

                {/* Replan bar */}
                {['PAUSED', 'FAILED', 'NEEDS_ATTENTION', 'APPROVAL_PENDING'].includes(mission.status) && (
                  <div className="flex gap-2 pt-2 border-t border-slate-100">
                    <input
                      type="text"
                      value={replanNotes}
                      onChange={(e) => setReplanNotes(e.target.value)}
                      placeholder="Optional replan adjustment notes..."
                      className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        runLifecycleAction(async () => {
                          const res = await api.replanMission(mission.id, replanNotes);
                          setReplanNotes('');
                          return res;
                        })
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-200 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Replan Remaining Tasks
                    </button>
                  </div>
                )}
              </div>

              {/* Execution DAG Tasks */}
              <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <GitBranch className="w-4 h-4 text-indigo-600" />
                    Execution Task Graph ({tasks.length})
                  </h4>
                  {details?.latestCheckpoint && (
                    <span className="text-[11px] text-slate-500">
                      Checkpoint #{details.latestCheckpoint.step_number} ({details.latestCheckpoint.node_name})
                    </span>
                  )}
                </div>

                {tasks.length === 0 ? (
                  <p className="text-xs text-slate-500">Planner has not generated tasks yet.</p>
                ) : (
                  <div className="space-y-2.5">
                    {tasks.map((t) => (
                      <div
                        key={t.id}
                        className="rounded-xl border border-slate-200 p-3.5 bg-slate-50/40 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-slate-900">{t.title}</span>
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-200/70 text-slate-700">
                              {t.task_key}
                            </span>
                            {t.tool_id && (
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100">
                                {t.tool_id}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {t.requires_approval && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800">
                                <ShieldAlert className="w-3 h-3" />
                                {t.risk_level}
                              </span>
                            )}
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">
                              {t.status}
                            </span>
                          </div>
                        </div>

                        {t.dependencies && t.dependencies.length > 0 && (
                          <p className="text-[11px] text-slate-500">
                            Depends on: {t.dependencies.join(', ')}
                            {t.parallel_group ? ` • Group: ${t.parallel_group}` : ''}
                          </p>
                        )}
                        {t.error_message && (
                          <p className="text-[11px] text-rose-600">{t.error_message}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Verified Final Report */}
              {mission.final_report && (
                <div className="bg-white rounded-2xl border border-emerald-200 p-6 shadow-sm space-y-3">
                  <h4 className="text-sm font-bold text-emerald-900 flex items-center gap-2">
                    <FileText className="w-4 h-4 text-emerald-600" />
                    Verified Mission Report
                  </h4>
                  <p className="text-sm text-slate-800">{mission.final_report.summary}</p>
                  {mission.final_report.metrics && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
                      <div className="rounded-xl bg-emerald-50 p-3">
                        <p className="text-[11px] text-emerald-700">Completed Tasks</p>
                        <p className="text-base font-bold text-emerald-950">{mission.final_report.metrics.completedTasks}</p>
                      </div>
                      <div className="rounded-xl bg-emerald-50 p-3">
                        <p className="text-[11px] text-emerald-700">Verified Tool Runs</p>
                        <p className="text-base font-bold text-emerald-950">{mission.final_report.metrics.toolExecutionsVerified}</p>
                      </div>
                      <div className="rounded-xl bg-emerald-50 p-3">
                        <p className="text-[11px] text-emerald-700">Tokens Used</p>
                        <p className="text-base font-bold text-emerald-950">
                          {Number(mission.final_report.metrics.inputTokens || 0) + Number(mission.final_report.metrics.outputTokens || 0)}
                        </p>
                      </div>
                      <div className="rounded-xl bg-emerald-50 p-3">
                        <p className="text-[11px] text-emerald-700">Estimated Cost</p>
                        <p className="text-base font-bold text-emerald-950">
                          ${Number(mission.final_report.metrics.estimatedCostUsd || 0).toFixed(4)}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Execution & Recovery Event Timeline */}
              <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
                <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Activity className="w-4 h-4 text-indigo-600" />
                  Audit & Event Timeline ({events.length})
                </h4>
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {events.map((ev) => (
                    <div key={ev.id} className="flex items-start gap-2.5 text-xs border-b border-slate-100 pb-2">
                      <Clock className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
                      <div className="flex-1">
                        <p className="text-slate-800 font-medium">{ev.message}</p>
                        <p className="text-[11px] text-slate-400">
                          {ev.event_type}
                          {ev.from_state && ev.to_state ? ` (${ev.from_state} -> ${ev.to_state})` : ''}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
