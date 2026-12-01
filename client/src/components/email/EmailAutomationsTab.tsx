import React, { useEffect, useState } from 'react';
import {
  Bell,
  CheckSquare,
  GitBranch,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  UserPlus,
  Zap
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailAutomation, EmailAutomationNode, EmailSequence, EmailTemplate } from '../../types';

const TRIGGER_OPTIONS = [
  { id: 'new_contact', label: 'New Contact Added' },
  { id: 'contact_registration', label: 'Contact Registration' },
  { id: 'form_submission', label: 'Form Submission' },
  { id: 'new_lead', label: 'New Lead Captured' },
  { id: 'incoming_email', label: 'Incoming Email / Reply' },
  { id: 'email_opened', label: 'Email Opened (Tracked)' },
  { id: 'email_clicked', label: 'Email Link Clicked' },
  { id: 'purchase_event', label: 'Purchase / Payment Event' },
  { id: 'appointment_booking', label: 'Appointment / Booking' },
  { id: 'tag_added', label: 'Contact Tag Added' },
  { id: 'status_changed', label: 'Contact Status Changed' },
  { id: 'scheduled_time', label: 'Scheduled Time Trigger' },
  { id: 'custom_event', label: 'Custom Application Event' },
  { id: 'webhook_event', label: 'Webhook Event' }
];

const ACTION_TYPES = [
  { id: 'send_email', label: 'Send Email' },
  { id: 'send_template', label: 'Send Reusable Template' },
  { id: 'generate_ai_email', label: 'Generate AI Email' },
  { id: 'condition', label: 'Branch / Condition' },
  { id: 'wait', label: 'Wait / Delay' },
  { id: 'add_tag', label: 'Add Contact Tag' },
  { id: 'remove_tag', label: 'Remove Contact Tag' },
  { id: 'update_contact', label: 'Update Contact Status' },
  { id: 'assign_contact', label: 'Assign Contact' },
  { id: 'create_task', label: 'Create Task' },
  { id: 'create_lead', label: 'Create / Promote Lead' },
  { id: 'send_followup', label: 'Send Follow-Up' },
  { id: 'send_whatsapp', label: 'Cross-Module: Send WhatsApp' },
  { id: 'enroll_sequence', label: 'Enroll in Email Sequence' },
  { id: 'notify_team', label: 'Notify Team (+ Telegram)' },
  { id: 'stop_automation', label: 'Stop Automation' }
];

interface EmailAutomationsTabProps {
  accounts: EmailAccount[];
  onNotify: (type: 'ok' | 'err', msg: string) => void;
}

export const EmailAutomationsTab: React.FC<EmailAutomationsTabProps> = ({ accounts, onNotify }) => {
  const [subTab, setSubTab] = useState<'workflows' | 'sequences' | 'followups' | 'events' | 'tasks'>('workflows');

  const [automations, setAutomations] = useState<EmailAutomation[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [sequences, setSequences] = useState<EmailSequence[]>([]);
  const [followupRules, setFollowupRules] = useState<any[]>([]);
  const [eventRules, setEventRules] = useState<any[]>([]);
  const [tasks, setTasks] = useState<any[]>([]);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);

  // Visual Workflow Builder Form
  const [showWfBuilder, setShowWfBuilder] = useState(false);
  const [wfName, setWfName] = useState('');
  const [wfTrigger, setWfTrigger] = useState('new_lead');
  const [wfAccountId, setWfAccountId] = useState(accounts[0]?.id || '');
  const [wfNodes, setWfNodes] = useState<EmailAutomationNode[]>([
    { id: 'n1', type: 'condition', label: 'Check Tag or Status', config: { type: 'contact_property', field: 'lead_status', operator: 'not_equals', value: 'customer' } },
    { id: 'n2', type: 'send_email', label: 'Send Welcome Email', config: { subject: 'Welcome {{name}}!', bodyHtml: '<p>Hi {{name}}, thanks for reaching out!</p>' } },
    { id: 'n3', type: 'wait', label: 'Wait 1 Day', config: { delayValue: 24, delayUnit: 'hours' } },
    { id: 'n4', type: 'notify_team', label: 'Alert Team', config: { message: 'Followed up with {{email}}', sendTelegram: true } }
  ]);
  const [wfEdges, setWfEdges] = useState<Array<{ from: string; to: string; branch?: 'true' | 'false' }>>([
    { from: 'n1', to: 'n2', branch: 'true' },
    { from: 'n1', to: 'n4', branch: 'false' },
    { from: 'n2', to: 'n3' },
    { from: 'n3', to: 'n4' }
  ]);

  // Sequence Form
  const [showSeqForm, setShowSeqForm] = useState(false);
  const [seqForm, setSeqForm] = useState({
    name: '',
    sequence_type: 'welcome',
    account_id: accounts[0]?.id || '',
    stop_on_reply: true,
    stop_on_converted: true,
    stop_on_unsubscribe: true,
    quiet_hours_start: '21:00',
    quiet_hours_end: '08:00',
    max_followups: 5
  });
  const [seqSteps, setSeqSteps] = useState<Array<any>>([
    { step_order: 1, delay_value: 0, delay_unit: 'minutes', subject: 'Welcome to us, {{name}}!', body_html: '<p>Hi {{name}}, glad you are here.</p>', use_ai: false },
    { step_order: 2, delay_value: 2, delay_unit: 'days', subject: 'Quick check-in, {{first_name}}', body_html: '<p>Just checking if you need any help getting started.</p>', use_ai: false }
  ]);
  const [enrollTargetEmail, setEnrollTargetEmail] = useState('');

  // Follow-up Form
  const [fuForm, setFuForm] = useState({
    name: '',
    scenario: 'no_reply',
    account_id: '',
    delay_hours: 48,
    max_followups: 3,
    subject_template: 'Following up, {{name}}',
    body_template: '<p>Hi {{name}}, circling back on our previous email. Would you like to schedule a quick call?</p>',
    use_ai: false,
    working_hours_only: true
  });

  // Event Rule Form
  const [evtForm, setEvtForm] = useState({
    name: '',
    event_type: 'new_lead',
    recipient_mode: 'contact',
    recipient_email: '',
    subject_template: 'Thanks for connecting, {{name}}',
    body_html_template: '<p>Hi {{name}}, we received your request and will reply shortly.</p>'
  });

  const loadAll = async () => {
    try {
      const [autoData, seqRows, fuRows, evtRows, taskRows, tplRows] = await Promise.all([
        api.getEmailAutomations(),
        api.getEmailSequences(),
        api.getEmailFollowups(),
        api.getEmailEventRules(),
        api.getEmailTasks(),
        api.getEmailTemplates()
      ]);
      setAutomations(autoData.automations || []);
      setRuns(autoData.runs || []);
      setSequences(seqRows);
      setFollowupRules(fuRows);
      setEventRules(evtRows);
      setTasks(taskRows);
      setTemplates(tplRows);
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleSaveWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.saveEmailAutomation({
        name: wfName.trim() || `Automation (${wfTrigger})`,
        trigger_type: wfTrigger,
        account_id: wfAccountId || null,
        nodes: wfNodes,
        edges: wfEdges
      });
      setShowWfBuilder(false);
      setWfName('');
      onNotify('ok', 'Native email automation saved & active!');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleCreateSequence = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createEmailSequence({ ...seqForm, steps: seqSteps });
      setShowSeqForm(false);
      setSeqForm(f => ({ ...f, name: '' }));
      onNotify('ok', 'Automated email sequence created!');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'workflows', label: `Visual Automations (${automations.length})`, icon: GitBranch },
          { id: 'sequences', label: `Drip Sequences (${sequences.length})`, icon: Layers },
          { id: 'followups', label: `Follow-Up Engine (${followupRules.length})`, icon: Sparkles },
          { id: 'events', label: `Event Notifications (${eventRules.length})`, icon: Bell },
          { id: 'tasks', label: `Email Tasks (${tasks.filter(t => t.status !== 'done').length})`, icon: CheckSquare }
        ].map(t => {
          const Icon = t.icon;
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setSubTab(t.id as any)}
              className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-1.5 transition ${
                active ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* 1. NATIVE VISUAL AUTOMATION BUILDER */}
      {subTab === 'workflows' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-slate-500">100% native SocialManager workflow engine supporting triggers, branching conditions, delays, AI emails &amp; cross-module WhatsApp/Telegram actions.</p>
            <button
              onClick={() => setShowWfBuilder(s => !s)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> New Native Automation
            </button>
          </div>

          {showWfBuilder && (
            <form onSubmit={handleSaveWorkflow} className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-4 shadow-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  required
                  value={wfName}
                  onChange={e => setWfName(e.target.value)}
                  placeholder="Automation Name (e.g. Lead Nurture & WhatsApp Branch)"
                  className="px-3 py-2 rounded-xl border border-slate-200 font-semibold"
                />
                <select value={wfTrigger} onChange={e => setWfTrigger(e.target.value)} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                  {TRIGGER_OPTIONS.map(t => <option key={t.id} value={t.id}>Trigger: {t.label}</option>)}
                </select>
                <select value={wfAccountId} onChange={e => setWfAccountId(e.target.value)} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                  <option value="">Default Email Account</option>
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.email_address}</option>)}
                </select>
              </div>

              {/* Visual Node Graph Pipeline */}
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-slate-800">Workflow Steps &amp; Branching Nodes</span>
                  <button
                    type="button"
                    onClick={() => {
                      const newId = `n${Date.now().toString().slice(-4)}`;
                      const prev = wfNodes[wfNodes.length - 1];
                      setWfNodes(prevNodes => [...prevNodes, { id: newId, type: 'send_email', label: 'Next Step', config: { subject: 'Follow up {{name}}', bodyHtml: '<p>Hi {{name}}</p>' } }]);
                      if (prev) setWfEdges(prevEdges => [...prevEdges, { from: prev.id, to: newId }]);
                    }}
                    className="px-3 py-1 rounded-lg bg-indigo-600 text-white font-semibold"
                  >
                    + Add Node
                  </button>
                </div>

                <div className="space-y-2">
                  {wfNodes.map((node, idx) => (
                    <div key={node.id} className="p-3 bg-white border border-slate-200 rounded-xl space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-[10px]">{idx + 1}. {node.id}</span>
                          <select
                            value={node.type}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, type: e.target.value } : n))}
                            className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 font-semibold"
                          >
                            {ACTION_TYPES.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
                          </select>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setWfNodes(ns => ns.filter(n => n.id !== node.id));
                            setWfEdges(es => es.filter(e => e.from !== node.id && e.to !== node.id));
                          }}
                          className="text-slate-400 hover:text-rose-600"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {node.type === 'condition' && (
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                          <select
                            value={node.config?.type || 'contact_property'}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, type: e.target.value } } : n))}
                            className="px-2 py-1.5 rounded-lg border border-slate-200 bg-white"
                          >
                            <option value="contact_property">Contact Property</option>
                            <option value="tags">Contact Tag</option>
                            <option value="email_engagement">Email Engagement</option>
                            <option value="previous_replies">Previous Replies</option>
                            <option value="ai_intent">AI Intent</option>
                            <option value="date_time">Business Hours / Date</option>
                          </select>
                          <input
                            value={node.config?.field || ''}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, field: e.target.value } } : n))}
                            placeholder="Field (e.g. lead_status / opened)"
                            className="px-2 py-1.5 rounded-lg border border-slate-200"
                          />
                          <input
                            value={node.config?.value || ''}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, value: e.target.value } } : n))}
                            placeholder="Expected Value"
                            className="px-2 py-1.5 rounded-lg border border-slate-200"
                          />
                          <div className="text-[11px] text-slate-500 flex items-center">True / False branch routing</div>
                        </div>
                      )}

                      {(node.type === 'send_email' || node.type === 'send_followup') && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            value={node.config?.subject || ''}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, subject: e.target.value } } : n))}
                            placeholder="Email Subject..."
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200"
                          />
                          <input
                            value={node.config?.bodyHtml || ''}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, bodyHtml: e.target.value } } : n))}
                            placeholder="HTML Body..."
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200"
                          />
                        </div>
                      )}

                      {node.type === 'send_template' && (
                        <select
                          value={node.config?.templateId || ''}
                          onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, templateId: Number(e.target.value) } } : n))}
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                        >
                          <option value="">Select Template...</option>
                          {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                        </select>
                      )}

                      {node.type === 'wait' && (
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="number"
                            value={node.config?.delayValue || 1}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, delayValue: Number(e.target.value) } } : n))}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200"
                          />
                          <select
                            value={node.config?.delayUnit || 'hours'}
                            onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, delayUnit: e.target.value } } : n))}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                          >
                            <option value="minutes">Minutes</option>
                            <option value="hours">Hours</option>
                            <option value="days">Days</option>
                          </select>
                        </div>
                      )}

                      {(node.type === 'add_tag' || node.type === 'remove_tag') && (
                        <input
                          value={node.config?.tag || ''}
                          onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, tag: e.target.value } } : n))}
                          placeholder="Tag Name"
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200"
                        />
                      )}

                      {(node.type === 'send_whatsapp' || node.type === 'notify_team' || node.type === 'generate_ai_email') && (
                        <input
                          value={node.config?.message || node.config?.prompt || ''}
                          onChange={e => setWfNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, message: e.target.value, prompt: e.target.value } } : n))}
                          placeholder={node.type === 'generate_ai_email' ? 'AI Email Generation Prompt...' : 'Notification / WhatsApp Message Template...'}
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200"
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <button type="submit" className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5">
                <Save className="w-3.5 h-3.5" /> Save Native Workflow
              </button>
            </form>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="font-bold text-slate-900">Saved Email Automations</div>
              {automations.length === 0 ? (
                <p className="text-slate-400 py-6 text-center">No visual email automations configured yet.</p>
              ) : (
                automations.map(wf => (
                  <div key={wf.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-bold text-slate-900">{wf.name}</div>
                      <div className="text-[11px] text-slate-500">
                        Trigger: <span className="font-mono text-indigo-700">{wf.trigger_type}</span> • {wf.nodes?.length || 0} nodes • Runs: {wf.run_count}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={async () => {
                          await api.toggleEmailAutomation(wf.id);
                          await loadAll();
                        }}
                        className={`px-2 py-1 rounded-lg font-bold text-[10px] uppercase ${wf.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                      >
                        {wf.is_active ? 'Active' : 'Paused'}
                      </button>
                      <button
                        onClick={async () => {
                          await api.triggerEmailAutomation(wf.id, { email: prompt('Test contact email:') || '' });
                          onNotify('ok', `Triggered "${wf.name}"!`);
                          await loadAll();
                        }}
                        className="px-2 py-1 rounded-lg bg-white border border-slate-200 hover:bg-indigo-50 text-indigo-700 font-semibold"
                      >
                        Test Run
                      </button>
                      <button onClick={async () => { await api.deleteEmailAutomation(wf.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600 p-1">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="font-bold text-slate-900">Recent Automation Runs ({runs.length})</div>
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {runs.length === 0 ? (
                  <p className="text-slate-400 py-6 text-center">No workflow executions recorded yet.</p>
                ) : (
                  runs.map(r => (
                    <div key={r.id} className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-slate-800">{r.trigger_event} → {r.email || 'System'}</div>
                        <div className="text-[10px] text-slate-400">{new Date(r.created_at).toLocaleString()}</div>
                        {r.error_message && <div className="text-[10px] text-rose-600">{r.error_message}</div>}
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        r.status === 'completed' ? 'bg-emerald-100 text-emerald-800'
                          : r.status === 'waiting' ? 'bg-amber-100 text-amber-800'
                          : r.status === 'failed' ? 'bg-rose-100 text-rose-800'
                          : 'bg-sky-100 text-sky-800'
                      }`}>{r.status}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 2. AUTOMATED SEQUENCES (DRIP) */}
      {subTab === 'sequences' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              value={enrollTargetEmail}
              onChange={e => setEnrollTargetEmail(e.target.value)}
              placeholder="Contact email to enroll in any sequence..."
              className="px-3 py-2 rounded-xl border border-slate-200 w-72"
            />
            <button
              onClick={() => setShowSeqForm(s => !s)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> Create Sequence Series
            </button>
          </div>

          {showSeqForm && (
            <form onSubmit={handleCreateSequence} className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input required value={seqForm.name} onChange={e => setSeqForm(f => ({ ...f, name: e.target.value }))} placeholder="Sequence Name (e.g. Onboarding Drip)" className="px-3 py-2 rounded-xl border border-slate-200 font-semibold" />
                <select value={seqForm.sequence_type} onChange={e => setSeqForm(f => ({ ...f, sequence_type: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                  <option value="welcome">Welcome Series</option>
                  <option value="nurture">New Lead Nurturing</option>
                  <option value="onboarding">Onboarding Sequence</option>
                  <option value="inquiry_followup">Inquiry Follow-Up</option>
                  <option value="appointment_reminder">Appointment Reminders</option>
                  <option value="abandoned_inquiry">Abandoned Inquiry Follow-Up</option>
                  <option value="reengagement">Re-Engagement</option>
                  <option value="feedback">Feedback Request</option>
                  <option value="retention">Customer Retention</option>
                  <option value="post_purchase">Post-Purchase</option>
                </select>
                <select value={seqForm.account_id} onChange={e => setSeqForm(f => ({ ...f, account_id: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                  <option value="">Default Account</option>
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.email_address}</option>)}
                </select>
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_reply} onChange={e => setSeqForm(f => ({ ...f, stop_on_reply: e.target.checked }))} />
                  <span>Stop on Reply</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_converted} onChange={e => setSeqForm(f => ({ ...f, stop_on_converted: e.target.checked }))} />
                  <span>Stop when Converted</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_unsubscribe} onChange={e => setSeqForm(f => ({ ...f, stop_on_unsubscribe: e.target.checked }))} />
                  <span>Stop on Unsubscribe</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <span>Quiet Hours (UTC):</span>
                  <input type="text" value={seqForm.quiet_hours_start} onChange={e => setSeqForm(f => ({ ...f, quiet_hours_start: e.target.value }))} className="w-16 px-2 py-1 rounded border border-slate-200" />
                  <span>to</span>
                  <input type="text" value={seqForm.quiet_hours_end} onChange={e => setSeqForm(f => ({ ...f, quiet_hours_end: e.target.value }))} className="w-16 px-2 py-1 rounded border border-slate-200" />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-700">Sequence Email Steps</span>
                  <button
                    type="button"
                    onClick={() => setSeqSteps(st => [...st, { step_order: st.length + 1, delay_value: 2, delay_unit: 'days', subject: `Follow-up #${st.length + 1}`, body_html: '<p>Checking back in, {{name}}.</p>', use_ai: false }])}
                    className="px-2.5 py-1 bg-slate-100 rounded-lg font-semibold"
                  >
                    + Add Step
                  </button>
                </div>
                {seqSteps.map((st, idx) => (
                  <div key={idx} className="p-3 bg-slate-50 border border-slate-200 rounded-xl grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                    <span className="sm:col-span-1 font-bold text-indigo-700">#{idx + 1}</span>
                    <input type="number" value={st.delay_value} onChange={e => setSeqSteps(prev => prev.map((x, i) => i === idx ? { ...x, delay_value: Number(e.target.value) } : x))} className="sm:col-span-1 px-2 py-1 rounded border border-slate-200 bg-white" />
                    <select value={st.delay_unit} onChange={e => setSeqSteps(prev => prev.map((x, i) => i === idx ? { ...x, delay_unit: e.target.value } : x))} className="sm:col-span-2 px-2 py-1 rounded border border-slate-200 bg-white">
                      <option value="minutes">Minutes</option>
                      <option value="hours">Hours</option>
                      <option value="days">Days</option>
                    </select>
                    <input value={st.subject} onChange={e => setSeqSteps(prev => prev.map((x, i) => i === idx ? { ...x, subject: e.target.value } : x))} placeholder="Subject" className="sm:col-span-3 px-2.5 py-1 rounded border border-slate-200 bg-white" />
                    <input value={st.body_html} onChange={e => setSeqSteps(prev => prev.map((x, i) => i === idx ? { ...x, body_html: e.target.value } : x))} placeholder="Body HTML" className="sm:col-span-4 px-2.5 py-1 rounded border border-slate-200 bg-white" />
                    <label className="sm:col-span-1 flex items-center gap-1 text-[10px]">
                      <input type="checkbox" checked={st.use_ai} onChange={e => setSeqSteps(prev => prev.map((x, i) => i === idx ? { ...x, use_ai: e.target.checked } : x))} />
                      AI
                    </label>
                  </div>
                ))}
              </div>
              <button type="submit" className="px-5 py-2 bg-indigo-600 text-white rounded-xl font-bold">Save Automated Sequence</button>
            </form>
          )}

          <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            {sequences.length === 0 ? (
              <p className="text-slate-400 py-8 text-center">No drip sequences created yet.</p>
            ) : (
              sequences.map(s => (
                <div key={s.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900">{s.name}</span>
                      <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-bold uppercase">{s.sequence_type}</span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {s.steps?.length || 0} steps • Enrolled: {s.enrolled_count} • Completed: {s.completed_count} • Replies Stopped: {s.replied_count}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={async () => {
                        if (!enrollTargetEmail.trim()) {
                          onNotify('err', 'Enter an email in the Enroll input box above first.');
                          return;
                        }
                        try {
                          await api.enrollInEmailSequence(s.id, { email: enrollTargetEmail.trim(), startImmediately: true });
                          onNotify('ok', `Enrolled ${enrollTargetEmail} into "${s.name}"!`);
                          await loadAll();
                        } catch (err: any) {
                          onNotify('err', err.message);
                        }
                      }}
                      className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white font-semibold flex items-center gap-1"
                    >
                      <UserPlus className="w-3 h-3" /> Enroll Contact
                    </button>
                    <button
                      onClick={async () => { await api.toggleEmailSequence(s.id); await loadAll(); }}
                      className={`px-2 py-1 rounded-lg font-bold text-[10px] uppercase ${s.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                    >
                      {s.is_active ? 'Active' : 'Paused'}
                    </button>
                    <button onClick={async () => { await api.deleteEmailSequence(s.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600 p-1">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 3. SMART FOLLOW-UP ENGINE */}
      {subTab === 'followups' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={async e => {
              e.preventDefault();
              await api.createEmailFollowup(fuForm);
              setFuForm(f => ({ ...f, name: '' }));
              onNotify('ok', 'Smart follow-up rule saved!');
              await loadAll();
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-4 space-y-3"
          >
            <div className="font-bold text-slate-900">Create Smart Follow-Up Rule</div>
            <input required value={fuForm.name} onChange={e => setFuForm(f => ({ ...f, name: e.target.value }))} placeholder="Rule Name (e.g. 48h No-Reply Nudge)" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="grid grid-cols-2 gap-2">
              <select value={fuForm.scenario} onChange={e => setFuForm(f => ({ ...f, scenario: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="no_reply">Recipient Did Not Reply</option>
                <option value="no_action">Delivered, No Action Taken</option>
                <option value="interested_lead">Lead Showed Interest</option>
                <option value="inactive_contact">Inactive Contact Re-engage</option>
              </select>
              <input type="number" value={fuForm.delay_hours} onChange={e => setFuForm(f => ({ ...f, delay_hours: Number(e.target.value) }))} placeholder="Delay Hours" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <input required value={fuForm.subject_template} onChange={e => setFuForm(f => ({ ...f, subject_template: e.target.value }))} placeholder="Subject Template" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <textarea rows={3} required value={fuForm.body_template} onChange={e => setFuForm(f => ({ ...f, body_template: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={fuForm.use_ai} onChange={e => setFuForm(f => ({ ...f, use_ai: e.target.checked }))} /> AI Personalize</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={fuForm.working_hours_only} onChange={e => setFuForm(f => ({ ...f, working_hours_only: e.target.checked }))} /> Working Hours Only</label>
            </div>
            <button type="submit" className="w-full py-2 bg-indigo-600 text-white rounded-xl font-bold">Save Follow-Up Rule</button>
          </form>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-900">Active Follow-Up Rules ({followupRules.length})</span>
              <button
                onClick={async () => {
                  const res = await api.runEmailFollowupsNow();
                  onNotify('ok', `Follow-up scan complete (${res.sent || 0} follow-ups dispatched).`);
                  await loadAll();
                }}
                className="px-3 py-1.5 rounded-xl bg-slate-900 text-white font-semibold flex items-center gap-1"
              >
                <Play className="w-3 h-3" /> Run Scan Now
              </button>
            </div>
            {followupRules.map(r => (
              <div key={r.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between">
                <div>
                  <div className="font-bold text-slate-800">{r.name}</div>
                  <div className="text-[11px] text-slate-500">Scenario: {r.scenario} • Delay: {r.delay_hours}h • Max: {r.max_followups} • Sent: {r.triggered_count}</div>
                </div>
                <button onClick={async () => { await api.deleteEmailFollowup(r.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4. EVENT-DRIVEN EMAIL NOTIFICATIONS */}
      {subTab === 'events' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={async e => {
              e.preventDefault();
              await api.saveEmailEventRule(evtForm);
              setEvtForm(f => ({ ...f, name: '' }));
              onNotify('ok', 'Event email notification rule saved!');
              await loadAll();
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-4 space-y-3"
          >
            <div className="font-bold text-slate-900">New System Event Email Rule</div>
            <input required value={evtForm.name} onChange={e => setEvtForm(f => ({ ...f, name: e.target.value }))} placeholder="Rule Name" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="grid grid-cols-2 gap-2">
              <select value={evtForm.event_type} onChange={e => setEvtForm(f => ({ ...f, event_type: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="new_lead">New Lead</option>
                <option value="new_registration">New Registration</option>
                <option value="form_submission">Form Submission</option>
                <option value="booking_confirmation">Booking Confirmation</option>
                <option value="payment_confirmation">Payment Confirmation</option>
                <option value="reminder">Reminder</option>
                <option value="status_update">Status Update</option>
                <option value="custom_event">Custom Event</option>
              </select>
              <select value={evtForm.recipient_mode} onChange={e => setEvtForm(f => ({ ...f, recipient_mode: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="contact">Send to Contact</option>
                <option value="team">Alert Team Account</option>
                <option value="custom">Custom Address</option>
              </select>
            </div>
            {evtForm.recipient_mode === 'custom' && (
              <input type="email" value={evtForm.recipient_email} onChange={e => setEvtForm(f => ({ ...f, recipient_email: e.target.value }))} placeholder="Recipient Email" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            )}
            <input required value={evtForm.subject_template} onChange={e => setEvtForm(f => ({ ...f, subject_template: e.target.value }))} placeholder="Subject Template" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <textarea rows={3} required value={evtForm.body_html_template} onChange={e => setEvtForm(f => ({ ...f, body_html_template: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <button type="submit" className="w-full py-2 bg-indigo-600 text-white rounded-xl font-bold">Add Event Email Rule</button>
          </form>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
            <div className="font-bold text-slate-900">Configured Event Email Notifications</div>
            {eventRules.map(rule => (
              <div key={rule.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold text-slate-900">{rule.name}</div>
                  <div className="text-[11px] text-slate-500">
                    Event: <span className="font-mono text-indigo-700">{rule.event_type}</span> • Sent: {rule.trigger_count} • Last: {rule.last_status || 'never'}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={async () => {
                      await api.saveEmailEventRule({ id: rule.id, is_enabled: rule.is_enabled ? 0 : 1 });
                      await loadAll();
                    }}
                    className={`px-2 py-1 rounded-lg font-bold text-[10px] uppercase ${rule.is_enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                  >
                    {rule.is_enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  <button onClick={async () => { await api.deleteEmailEventRule(rule.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5. EMAIL TASKS */}
      {subTab === 'tasks' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-900">Action Tasks Converted from Emails &amp; AI Extraction</span>
            <button onClick={loadAll} className="p-1.5 rounded-lg border border-slate-200"><RefreshCw className="w-3.5 h-3.5" /></button>
          </div>
          {tasks.length === 0 ? (
            <p className="text-slate-400 py-8 text-center">No tasks yet. Use "Extract Tasks" or "Create Task" inside the Email Inbox.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {tasks.map(t => (
                <div key={t.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className={`font-bold ${t.status === 'done' ? 'line-through text-slate-400' : 'text-slate-900'}`}>{t.title}</div>
                    <div className="text-[11px] text-slate-500">{t.contact_email || ''} {t.description ? `• ${t.description}` : ''}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={async () => {
                        await api.updateEmailTask(t.id, { status: t.status === 'done' ? 'open' : 'done' });
                        await loadAll();
                      }}
                      className={`px-2.5 py-1 rounded-lg font-semibold ${t.status === 'done' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}
                    >
                      {t.status === 'done' ? 'Completed' : 'Mark Done'}
                    </button>
                    <button onClick={async () => { await api.deleteEmailTask(t.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
