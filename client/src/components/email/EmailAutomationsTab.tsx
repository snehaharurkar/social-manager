import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BookOpen,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  Eye,
  GitBranch,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  UserPlus,
  X
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailAutomation, EmailAutomationNode, EmailSequence, EmailTemplate } from '../../types';
import { ConfirmDialog, InfoHint, getAccountDisplayName } from './emailUiUtils';

const TRIGGER_OPTIONS = [
  { id: 'new_lead', label: 'New Lead Captured', hint: 'Runs when a new lead arrives from any channel.' },
  { id: 'new_contact', label: 'New Contact Added', hint: 'Runs whenever a new person is added to your contacts.' },
  { id: 'no_response', label: 'No response received', hint: 'Runs when a contact has not replied after a configured wait.' },
  { id: 'scheduled_time', label: 'Scheduled Time / Event Date', hint: 'Runs on a scheduled timer or before a configured event date.' },
  { id: 'contact_registration', label: 'Contact Registration', hint: 'Runs when someone signs up or registers.' },
  { id: 'form_submission', label: 'Form Submission', hint: 'Runs when a visitor submits a contact form.' },
  { id: 'incoming_email', label: 'Incoming Email / Reply', hint: 'Runs when a contact sends you a new email or reply.' },
  { id: 'email_opened', label: 'Email Opened', hint: 'Runs when a recipient opens a tracked email.' },
  { id: 'email_clicked', label: 'Email Link Clicked', hint: 'Runs when a recipient clicks a link in your email.' },
  { id: 'purchase_event', label: 'Purchase / Payment Event', hint: 'Runs after a payment or order completes.' },
  { id: 'appointment_booking', label: 'Appointment / Booking', hint: 'Runs when a meeting or booking is confirmed.' },
  { id: 'tag_added', label: 'Contact Tag Added', hint: 'Runs when a specific tag is added to a contact.' },
  { id: 'status_changed', label: 'Lead Status Changed', hint: 'Runs when a contact moves to a new lead stage.' },
  { id: 'custom_event', label: 'Custom Event', hint: 'Runs from a custom app event.' },
  { id: 'webhook_event', label: 'Webhook Event', hint: 'Runs when an external webhook is received.' }
];

const ACTION_TYPES = [
  { id: 'send_email', label: 'Send an Email', hint: 'Sends a customized email right away.' },
  { id: 'send_template', label: 'Send a Saved Template', hint: 'Sends one of your reusable email templates.' },
  { id: 'generate_ai_email', label: 'Write & Send with AI', hint: 'Uses AI to personalize the email for the contact.' },
  { id: 'wait', label: 'Wait / Delay', hint: 'Pauses before moving to the next step.' },
  { id: 'add_tag', label: 'Add a Tag to Contact', hint: 'Labels the contact (e.g. "interested" or "vip").' },
  { id: 'remove_tag', label: 'Remove a Tag', hint: 'Removes a tag from the contact.' },
  { id: 'update_contact', label: 'Update Lead Status', hint: 'Updates the contact status (e.g. Qualified).' },
  { id: 'assign_contact', label: 'Assign to Team Member', hint: 'Assigns ownership of the contact.' },
  { id: 'create_task', label: 'Create Follow-up Task', hint: 'Adds a reminder task for your team.' },
  { id: 'create_lead', label: 'Save as Interested Lead', hint: 'Promotes the contact to an active lead.' },
  { id: 'send_followup', label: 'Send Follow-Up Email', hint: 'Sends a follow-up nudge.' },
  { id: 'send_whatsapp', label: 'Send WhatsApp Message', hint: 'Sends a follow-up via your connected WhatsApp.' },
  { id: 'enroll_sequence', label: 'Add to Drip Sequence', hint: 'Starts a multi-step email series.' },
  { id: 'notify_team', label: 'Notify Team (+ Telegram)', hint: 'Alerts your team internally.' },
  { id: 'condition', label: 'Check Condition (Branch)', hint: 'Checks a rule before continuing.' },
  { id: 'stop_automation', label: 'Stop Workflow', hint: 'Ends the automation here.' }
];

const BUILDER_STEPS = [
  { step: 1, title: '1. Choose Trigger' },
  { step: 2, title: '2. Condition' },
  { step: 3, title: '3. Choose Action' },
  { step: 4, title: '4. Configure' },
  { step: 5, title: '5. Review & Test' },
  { step: 6, title: '6. Activate' }
];

interface WorkflowTemplateDef {
  id: string;
  name: string;
  summary: string;
  triggerLabel: string;
  actionLabel: string;
  trigger: string;
  useCondition: boolean;
  condition: { type: string; field: string; operator: string; value: string };
  primaryActionType: string;
  nodes: EmailAutomationNode[];
}

const WORKFLOW_TEMPLATES: WorkflowTemplateDef[] = [
  {
    id: 'new_lead_welcome',
    name: 'New Lead Welcome Email',
    summary: 'Automatically send a friendly welcome email as soon as a new lead is created.',
    triggerLabel: 'New lead created',
    actionLabel: 'Send a welcome email',
    trigger: 'new_lead',
    useCondition: true,
    condition: { type: 'contact_property', field: 'lead_status', operator: 'not_equals', value: 'customer' },
    primaryActionType: 'send_email',
    nodes: [
      {
        id: 'act1',
        type: 'send_email',
        label: 'Send Welcome Email',
        config: {
          subject: 'Welcome, {{name}}! Thanks for reaching out',
          bodyHtml: '<p>Hi {{name}},</p><p>Thanks for connecting with us! Let us know how we can help.</p>'
        }
      }
    ]
  },
  {
    id: 'followup_reminder',
    name: 'Follow-up Reminder',
    summary: 'Create a follow-up reminder task automatically after a delay when no response is received.',
    triggerLabel: 'No response received',
    actionLabel: 'Create follow-up task after delay',
    trigger: 'no_response',
    useCondition: false,
    condition: { type: 'previous_replies', field: 'replies', operator: 'equals', value: '0' },
    primaryActionType: 'wait',
    nodes: [
      {
        id: 'act1',
        type: 'wait',
        label: 'Wait Before Follow-up',
        config: { delayValue: 48, delayUnit: 'hours' }
      },
      {
        id: 'act2',
        type: 'create_task',
        label: 'Create Follow-up Task',
        config: {
          title: 'Follow up with {{name}} — no response received',
          description: 'Reached delay window without reply.',
          priority: 'high',
          assignedTo: 'Sales Owner'
        }
      }
    ]
  },
  {
    id: 'new_contact_notification',
    name: 'New Contact Notification',
    summary: 'Alert the assigned team member immediately whenever a new contact is added.',
    triggerLabel: 'New contact added',
    actionLabel: 'Notify assigned team member',
    trigger: 'new_contact',
    useCondition: false,
    condition: { type: 'contact_property', field: 'lead_status', operator: 'not_equals', value: 'lost' },
    primaryActionType: 'notify_team',
    nodes: [
      {
        id: 'act1',
        type: 'notify_team',
        label: 'Notify Team Member',
        config: {
          title: 'New Contact Added',
          message: 'New contact {{name}} ({{email}}) was added. Assigned to team for follow-up.',
          assignedTo: 'Account Manager',
          sendTelegram: true
        }
      }
    ]
  },
  {
    id: 'event_reminder',
    name: 'Event Reminder',
    summary: 'Send a timely reminder email as your configured event date approaches.',
    triggerLabel: 'Configured event date approaching',
    actionLabel: 'Send reminder email',
    trigger: 'scheduled_time',
    useCondition: false,
    condition: { type: 'contact_property', field: 'lead_status', operator: 'not_equals', value: 'lost' },
    primaryActionType: 'send_email',
    nodes: [
      {
        id: 'act1',
        type: 'send_email',
        label: 'Send Event Reminder Email',
        config: {
          eventDate: '',
          daysBefore: 2,
          subject: 'Reminder: Your upcoming session starts soon, {{name}}',
          bodyHtml: '<p>Hi {{name}},</p><p>This is a friendly reminder about our upcoming event. Reply if you need anything!</p>'
        }
      }
    ]
  },
  {
    id: 'lead_assignment',
    name: 'Lead Assignment',
    summary: 'Automatically assign newly captured leads to a designated team member.',
    triggerLabel: 'New lead captured',
    actionLabel: 'Assign lead to team member',
    trigger: 'new_lead',
    useCondition: false,
    condition: { type: 'contact_property', field: 'lead_status', operator: 'equals', value: 'new' },
    primaryActionType: 'assign_contact',
    nodes: [
      {
        id: 'act1',
        type: 'assign_contact',
        label: 'Assign Lead to Team Member',
        config: {
          assignedTo: 'Sales Team',
          leadStatus: 'engaged'
        }
      }
    ]
  }
];

interface EmailAutomationsTabProps {
  accounts: EmailAccount[];
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  initialAction?: string | null;
  onClearInitialAction?: () => void;
}

export const EmailAutomationsTab: React.FC<EmailAutomationsTabProps> = ({
  accounts,
  onNotify,
  initialAction,
  onClearInitialAction
}) => {
  const [subTab, setSubTab] = useState<'workflows' | 'sequences' | 'followups' | 'events' | 'tasks'>('workflows');

  const [automations, setAutomations] = useState<EmailAutomation[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [sequences, setSequences] = useState<EmailSequence[]>([]);
  const [followupRules, setFollowupRules] = useState<any[]>([]);
  const [eventRules, setEventRules] = useState<any[]>([]);
  const [tasks, setTasks] = useState<any[]>([]);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);

  // 6-Step Guided Workflow Builder State
  const [showHowItWorks, setShowHowItWorks] = useState(false);
  const [showWfBuilder, setShowWfBuilder] = useState(false);
  const [builderStep, setBuilderStep] = useState(1);
  const [wfName, setWfName] = useState('');
  const [wfDescription, setWfDescription] = useState('');
  const [wfTrigger, setWfTrigger] = useState('new_lead');
  const [wfAccountId, setWfAccountId] = useState(accounts[0]?.id || '');

  const [useCondition, setUseCondition] = useState(true);
  const [conditionConfig, setConditionConfig] = useState({
    type: 'contact_property',
    field: 'lead_status',
    operator: 'not_equals',
    value: 'customer'
  });

  const [primaryActionType, setPrimaryActionType] = useState('send_email');
  const [actionNodes, setActionNodes] = useState<EmailAutomationNode[]>([
    {
      id: 'act1',
      type: 'send_email',
      label: 'Send Welcome Email',
      config: { subject: 'Thanks for connecting, {{name}}!', bodyHtml: '<p>Hi {{name}},</p><p>Thanks for reaching out! We will be in touch shortly.</p>' }
    }
  ]);

  const [previewResult, setPreviewResult] = useState<string[] | null>(null);
  const [savingWf, setSavingWf] = useState(false);

  // Test / Preview Existing Automation Modal
  const [testTargetWf, setTestTargetWf] = useState<EmailAutomation | null>(null);
  const [testContactEmail, setTestContactEmail] = useState('');
  const [runningTest, setRunningTest] = useState(false);
  const [dryRunPreviewLog, setDryRunPreviewLog] = useState<string[] | null>(null);
  const [testedWfIds, setTestedWfIds] = useState<Set<number>>(new Set());
  const [testBeforeActivateHint, setTestBeforeActivateHint] = useState(false);

  // Explicit Confirmation Dialog
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    tone?: 'primary' | 'warning' | 'danger';
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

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

  const openGuidedBuilder = (tpl?: WorkflowTemplateDef) => {
    setSubTab('workflows');
    setBuilderStep(1);
    setWfAccountId(accounts.find(a => a.is_default === 1)?.id || accounts[0]?.id || '');
    if (tpl) {
      setWfName(tpl.name);
      setWfDescription(tpl.summary);
      setWfTrigger(tpl.trigger);
      setUseCondition(tpl.useCondition);
      setConditionConfig({ ...tpl.condition });
      setPrimaryActionType(tpl.primaryActionType);
      setActionNodes(tpl.nodes.map(n => ({ ...n, config: { ...(n.config || {}) } })));
    } else {
      setWfName('');
      setWfDescription('');
      setWfTrigger('new_lead');
      setUseCondition(true);
      setConditionConfig({ type: 'contact_property', field: 'lead_status', operator: 'not_equals', value: 'customer' });
      setPrimaryActionType('send_email');
      setActionNodes([
        {
          id: 'act1',
          type: 'send_email',
          label: 'Send Email',
          config: { subject: 'Thanks for connecting, {{name}}!', bodyHtml: '<p>Hi {{name}},</p><p>Thanks for reaching out!</p>' }
        }
      ]);
    }
    setPreviewResult(null);
    setShowWfBuilder(true);
  };

  useEffect(() => {
    if (initialAction === 'new-automation') {
      openGuidedBuilder();
      onClearInitialAction?.();
    }
  }, [initialAction]);

  const buildWorkflowPayload = (activateNow: boolean) => {
    const nodes: EmailAutomationNode[] = [];
    const edges: Array<{ from: string; to: string; branch?: 'true' | 'false' }> = [];

    const firstAction = actionNodes[0];
    if (useCondition) {
      nodes.push({
        id: 'cond1',
        type: 'condition',
        label: 'Check Condition',
        config: { ...conditionConfig }
      });
      if (firstAction) {
        edges.push({ from: 'cond1', to: firstAction.id, branch: 'true' });
      }
    }

    actionNodes.forEach((node, index) => {
      nodes.push(node);
      if (index > 0) {
        edges.push({ from: actionNodes[index - 1].id, to: node.id });
      }
    });

    return {
      name: wfName.trim() || `When ${TRIGGER_OPTIONS.find(t => t.id === wfTrigger)?.label || wfTrigger}`,
      description: wfDescription.trim(),
      trigger_type: wfTrigger,
      account_id: wfAccountId || null,
      nodes,
      edges,
      is_active: activateNow ? 1 : 0
    };
  };

  const handleSaveWorkflow = async (activateNow: boolean) => {
    setSavingWf(true);
    try {
      const payload = buildWorkflowPayload(activateNow);
      await api.saveEmailAutomation(payload);
      setShowWfBuilder(false);
      onNotify(
        'ok',
        activateNow
          ? `Automation "${payload.name}" saved and activated!`
          : `Automation "${payload.name}" saved as Draft. You can test and activate it anytime.`
      );
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message || 'Could not save automation.');
    } finally {
      setSavingWf(false);
    }
  };

  const runBuilderPreview = () => {
    const trigLabel = TRIGGER_OPTIONS.find(t => t.id === wfTrigger)?.label || wfTrigger;
    const steps: string[] = [
      `1. Triggered when: "${trigLabel}" occurs for a contact (e.g. alex@example.com).`
    ];
    if (useCondition) {
      steps.push(`2. Condition checked: ${conditionConfig.field || conditionConfig.type} ${conditionConfig.operator.replace('_', ' ')} "${conditionConfig.value}". If false, stops safely.`);
    } else {
      steps.push('2. Condition: Always run (no filter).');
    }
    actionNodes.forEach((n, idx) => {
      const actLabel = ACTION_TYPES.find(a => a.id === n.type)?.label || n.type;
      steps.push(`${idx + 3}. Action: ${actLabel}${n.config?.subject ? ` ("${n.config.subject}")` : n.config?.tag ? ` ("${n.config.tag}")` : n.config?.delayValue ? ` (${n.config.delayValue} ${n.config.delayUnit || 'hours'})` : ''}.`);
    });
    steps.push('Preview complete — no real emails were sent.');
    setPreviewResult(steps);
  };

  const getAutomationStatusBadge = (wf: EmailAutomation) => {
    const latestRun = runs.find(r => r.automation_id === wf.id);
    if (latestRun?.status === 'failed') {
      return { label: 'Failed', cls: 'bg-rose-100 text-rose-800' };
    }
    if (wf.is_active === 1) {
      return { label: 'Active', cls: 'bg-emerald-100 text-emerald-800' };
    }
    if (Number(wf.run_count || 0) === 0) {
      return { label: 'Draft', cls: 'bg-slate-100 text-slate-700' };
    }
    return { label: 'Paused', cls: 'bg-amber-100 text-amber-800' };
  };

  const handleCreateSequence = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createEmailSequence({ ...seqForm, steps: seqSteps });
      setShowSeqForm(false);
      setSeqForm(f => ({ ...f, name: '' }));
      onNotify('ok', 'Email sequence created!');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {/* Friendly Intro & Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'workflows', label: `Workflows (${automations.length})`, icon: GitBranch },
            { id: 'sequences', label: `Email Sequences (${sequences.length})`, icon: Layers },
            { id: 'followups', label: `Smart Follow-Ups (${followupRules.length})`, icon: Sparkles },
            { id: 'events', label: `Event Alerts (${eventRules.length})`, icon: Bell },
            { id: 'tasks', label: `Follow-up Tasks (${tasks.filter(t => t.status !== 'done').length})`, icon: CheckSquare }
          ].map(t => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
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

        {subTab === 'workflows' && (
          <button
            type="button"
            onClick={() => openGuidedBuilder()}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> Create Automation
          </button>
        )}
      </div>

      {/* 1. GUIDED WORKFLOW BUILDER & SAVED AUTOMATIONS */}
      {subTab === 'workflows' && (
        <div className="space-y-4">
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900">
                  Automations help you perform repetitive email tasks automatically when a particular event occurs.
                </p>
                <p className="text-[11px] text-slate-600">
                  New workflows always start safely in <strong>Draft</strong> mode and never send emails until you test/preview them and confirm activation.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowHowItWorks(v => !v)}
                className="px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1.5 shrink-0"
              >
                <BookOpen className="w-3.5 h-3.5 text-indigo-600" />
                <span>How this works</span>
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showHowItWorks ? 'rotate-180' : ''}`} />
              </button>
            </div>

            {showHowItWorks && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 pt-2 border-t border-slate-200">
                <div className="p-3 rounded-xl bg-white border border-slate-200">
                  <div className="font-bold text-slate-900">1. Trigger (When)</div>
                  <p className="text-[11px] text-slate-500 mt-0.5">Choose the event that starts the workflow, such as a new lead, new contact, or no reply.</p>
                </div>
                <div className="p-3 rounded-xl bg-white border border-slate-200">
                  <div className="font-bold text-slate-900">2. Condition (If)</div>
                  <p className="text-[11px] text-slate-500 mt-0.5">Optionally filter who qualifies using lead status, tags, or engagement.</p>
                </div>
                <div className="p-3 rounded-xl bg-white border border-slate-200">
                  <div className="font-bold text-slate-900">3. Action (Then)</div>
                  <p className="text-[11px] text-slate-500 mt-0.5">Send a welcome email, create a follow-up task, notify your team, or assign the lead.</p>
                </div>
                <div className="p-3 rounded-xl bg-white border border-slate-200">
                  <div className="font-bold text-slate-900">4. Preview &amp; Activate</div>
                  <p className="text-[11px] text-slate-500 mt-0.5">Run a safe dry-run preview first, then explicitly confirm before turning it on.</p>
                </div>
              </div>
            )}
          </div>

          {/* 5 Configurable Quick-Start Templates */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Quick-Start Workflow Templates</h3>
                <p className="text-[11px] text-slate-500">Pick a common workflow below to customize its trigger, delay, email content, and team assignment.</p>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-2.5">
              {WORKFLOW_TEMPLATES.map(tpl => (
                <div key={tpl.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 flex flex-col justify-between gap-2.5">
                  <div className="space-y-1">
                    <div className="font-bold text-slate-900">{tpl.name}</div>
                    <p className="text-[11px] text-slate-500 leading-relaxed">{tpl.summary}</p>
                    <div className="text-[10px] text-slate-600 pt-1">
                      <div><strong>Trigger:</strong> {tpl.triggerLabel}</div>
                      <div><strong>Action:</strong> {tpl.actionLabel}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => openGuidedBuilder(tpl)}
                    className="w-full py-1.5 rounded-lg bg-white border border-indigo-200 hover:bg-indigo-50 text-indigo-700 font-bold"
                  >
                    Use Template
                  </button>
                </div>
              ))}
            </div>
          </div>

          {showWfBuilder && (
            <div className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-5 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Guided Workflow Builder</h3>
                  <p className="text-[11px] text-slate-500">Build your automation step by step and preview it before turning it on.</p>
                </div>
                <button type="button" onClick={() => setShowWfBuilder(false)} className="text-slate-400 hover:text-slate-700 px-1.5">✕</button>
              </div>

              {/* 6-Step Stepper */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                {BUILDER_STEPS.map(s => {
                  const active = builderStep === s.step;
                  const done = builderStep > s.step;
                  return (
                    <button
                      key={s.step}
                      type="button"
                      onClick={() => setBuilderStep(s.step)}
                      className={`px-3 py-2 rounded-xl border text-left font-semibold transition ${
                        active
                          ? 'bg-indigo-600 border-indigo-600 text-white'
                          : done
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {s.title}
                    </button>
                  );
                })}
              </div>

              {/* Step 1: Choose a Trigger */}
              {builderStep === 1 && (
                <div className="space-y-4">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 1: Choose what starts this automation</h4>
                    <p className="text-slate-500">Name your workflow and select the event (trigger) that starts it.</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Workflow Name *</label>
                      <input
                        value={wfName}
                        onChange={e => setWfName(e.target.value)}
                        placeholder="e.g. Welcome New Leads Automatically"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      />
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Short Description (Optional)</label>
                      <input
                        value={wfDescription}
                        onChange={e => setWfDescription(e.target.value)}
                        placeholder="What does this workflow do?"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 block mb-1.5">When should it run? (Trigger)</label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-64 overflow-y-auto pr-1">
                      {TRIGGER_OPTIONS.map(t => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setWfTrigger(t.id)}
                          className={`p-3 rounded-xl border text-left transition ${
                            wfTrigger === t.id ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-300'
                          }`}
                        >
                          <div className="font-bold text-slate-900">{t.label}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">{t.hint}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Step 2: Choose a Condition */}
              {builderStep === 2 && (
                <div className="space-y-4">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 2: Choose an optional condition</h4>
                    <p className="text-slate-500">Decide whether this workflow should run for everyone or only contacts matching a rule.</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => setUseCondition(false)}
                      className={`p-3.5 rounded-xl border text-left transition ${
                        !useCondition ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="font-bold text-slate-900">Run for everyone (No filter)</div>
                      <p className="text-[11px] text-slate-500 mt-0.5">Every time the trigger happens, run the actions right away.</p>
                    </button>
                    <button
                      type="button"
                      onClick={() => setUseCondition(true)}
                      className={`p-3.5 rounded-xl border text-left transition ${
                        useCondition ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="font-bold text-slate-900">Only run if a condition is met</div>
                      <p className="text-[11px] text-slate-500 mt-0.5">Check a contact's lead status, tag, or engagement first.</p>
                    </button>
                  </div>

                  {useCondition && (
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 p-4 rounded-xl bg-slate-50 border border-slate-200">
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Check What</label>
                        <select
                          value={conditionConfig.type}
                          onChange={e => setConditionConfig(c => ({ ...c, type: e.target.value }))}
                          className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white"
                        >
                          <option value="contact_property">Contact Property</option>
                          <option value="tags">Contact Tag</option>
                          <option value="email_engagement">Email Engagement</option>
                          <option value="previous_replies">Previous Replies</option>
                          <option value="ai_intent">AI Intent</option>
                          <option value="date_time">Business Hours</option>
                        </select>
                      </div>
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Field</label>
                        <input
                          value={conditionConfig.field}
                          onChange={e => setConditionConfig(c => ({ ...c, field: e.target.value }))}
                          placeholder="e.g. lead_status"
                          className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white"
                        />
                      </div>
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Rule</label>
                        <select
                          value={conditionConfig.operator}
                          onChange={e => setConditionConfig(c => ({ ...c, operator: e.target.value }))}
                          className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white"
                        >
                          <option value="equals">Equals</option>
                          <option value="not_equals">Does not equal</option>
                          <option value="contains">Contains</option>
                          <option value="not_contains">Does not contain</option>
                        </select>
                      </div>
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Value</label>
                        <input
                          value={conditionConfig.value}
                          onChange={e => setConditionConfig(c => ({ ...c, value: e.target.value }))}
                          placeholder="e.g. customer"
                          className="w-full px-2.5 py-2 rounded-xl border border-slate-200 bg-white"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Step 3: Choose an Action */}
              {builderStep === 3 && (
                <div className="space-y-4">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 3: Choose what action should happen</h4>
                    <p className="text-slate-500">Pick the primary action for this workflow. You can also add follow-up steps in the next step.</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-64 overflow-y-auto pr-1">
                    {ACTION_TYPES.filter(a => a.id !== 'condition').map(act => (
                      <button
                        key={act.id}
                        type="button"
                        onClick={() => {
                          setPrimaryActionType(act.id);
                          setActionNodes(prev => {
                            const next = [...prev];
                            next[0] = {
                              id: next[0]?.id || 'act1',
                              type: act.id,
                              label: act.label,
                              config: next[0]?.config || {}
                            };
                            return next;
                          });
                        }}
                        className={`p-3 rounded-xl border text-left transition ${
                          primaryActionType === act.id ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-300'
                        }`}
                      >
                        <div className="font-bold text-slate-900">{act.label}</div>
                        <div className="text-[11px] text-slate-500 mt-0.5">{act.hint}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Step 4: Configure the Action(s) */}
              {builderStep === 4 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">Step 4: Configure your action details</h4>
                      <p className="text-slate-500">Fill in the email content, tag, delay, or notification details below.</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActionNodes(prev => [
                        ...prev,
                        { id: `act_${Date.now().toString().slice(-4)}`, type: 'wait', label: 'Wait', config: { delayValue: 24, delayUnit: 'hours' } }
                      ])}
                      className="px-3 py-1.5 rounded-xl bg-slate-900 text-white font-semibold flex items-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Another Step
                    </button>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Send Emails From Account</label>
                    <select
                      value={wfAccountId}
                      onChange={e => setWfAccountId(e.target.value)}
                      className="w-full sm:w-80 px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="">Default Connected Account</option>
                      {accounts.map(a => (
                        <option key={a.id} value={a.id}>{getAccountDisplayName(a)} ({a.email_address})</option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-3">
                    {actionNodes.map((node, idx) => (
                      <div key={node.id} className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-bold">Step {idx + 1}</span>
                            <select
                              value={node.type}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, type: e.target.value } : n))}
                              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white font-semibold"
                            >
                              {ACTION_TYPES.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
                            </select>
                          </div>
                          {actionNodes.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setActionNodes(ns => ns.filter(n => n.id !== node.id))}
                              className="text-slate-400 hover:text-rose-600"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        {(node.type === 'send_email' || node.type === 'send_followup') && (
                          <div className="space-y-2">
                            {wfTrigger === 'scheduled_time' && (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 rounded-lg bg-indigo-50/60 border border-indigo-100">
                                <div>
                                  <label className="text-[11px] font-semibold text-slate-700 block mb-1">Configured Event Date</label>
                                  <input
                                    type="date"
                                    value={node.config?.eventDate || ''}
                                    onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, eventDate: e.target.value } } : n))}
                                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                                  />
                                </div>
                                <div>
                                  <label className="text-[11px] font-semibold text-slate-700 block mb-1">Remind Days Before Event</label>
                                  <input
                                    type="number"
                                    min={0}
                                    value={node.config?.daysBefore ?? 2}
                                    onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, daysBefore: Number(e.target.value) } } : n))}
                                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                                  />
                                </div>
                              </div>
                            )}
                            <input
                              value={node.config?.subject || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, subject: e.target.value } } : n))}
                              placeholder="Email Subject (supports {{name}})"
                              className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                            <textarea
                              rows={3}
                              value={node.config?.bodyHtml || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, bodyHtml: e.target.value } } : n))}
                              placeholder="Email body content..."
                              className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                          </div>
                        )}

                        {node.type === 'send_template' && (
                          <select
                            value={node.config?.templateId || ''}
                            onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, templateId: Number(e.target.value) } } : n))}
                            className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                          >
                            <option value="">Choose an email template...</option>
                            {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                          </select>
                        )}

                        {node.type === 'wait' && (
                          <div className="grid grid-cols-2 gap-2">
                            <input
                              type="number"
                              min={1}
                              value={node.config?.delayValue || 1}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, delayValue: Number(e.target.value) } } : n))}
                              className="px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                            <select
                              value={node.config?.delayUnit || 'hours'}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, delayUnit: e.target.value } } : n))}
                              className="px-3 py-2 rounded-lg border border-slate-200 bg-white"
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
                            onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? { ...n, config: { ...n.config, tag: e.target.value } } : n))}
                            placeholder="Tag name (e.g. newsletter-vip)"
                            className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                          />
                        )}

                        {node.type === 'update_contact' && (
                          <select
                            aria-label="Updated lead status"
                            value={node.config?.leadStatus || node.config?.lead_status || 'engaged'}
                            onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                              ...n,
                              config: { ...n.config, leadStatus: e.target.value, lead_status: e.target.value }
                            } : n))}
                            className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                          >
                            <option value="new">New</option>
                            <option value="contacted">Contacted</option>
                            <option value="engaged">Engaged</option>
                            <option value="interested">Interested</option>
                            <option value="qualified">Qualified</option>
                            <option value="customer">Customer</option>
                            <option value="converted">Converted</option>
                            <option value="lost">Lost</option>
                          </select>
                        )}

                        {node.type === 'assign_contact' && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              value={node.config?.assignedTo || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                ...n,
                                config: { ...n.config, assignedTo: e.target.value }
                              } : n))}
                              placeholder="Assign to team member (e.g. Sales Team or alice@company.com)"
                              className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                            <select
                              aria-label="Set lead status after assignment"
                              value={node.config?.leadStatus || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                ...n,
                                config: { ...n.config, leadStatus: e.target.value }
                              } : n))}
                              className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            >
                              <option value="">Keep current lead status</option>
                              <option value="engaged">Set status: Engaged</option>
                              <option value="interested">Set status: Interested</option>
                              <option value="qualified">Set status: Qualified</option>
                            </select>
                          </div>
                        )}

                        {node.type === 'create_task' && (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <input
                              value={node.config?.title || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                ...n,
                                config: { ...n.config, title: e.target.value }
                              } : n))}
                              placeholder="Task title (e.g. Follow up with {{name}})"
                              className="sm:col-span-2 px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                            <input
                              value={node.config?.assignedTo || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                ...n,
                                config: { ...n.config, assignedTo: e.target.value }
                              } : n))}
                              placeholder="Assignee (optional)"
                              className="px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                          </div>
                        )}

                        {node.type === 'notify_team' && (
                          <div className="space-y-2">
                            <input
                              value={node.config?.message || ''}
                              onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                ...n,
                                config: { ...n.config, message: e.target.value }
                              } : n))}
                              placeholder="Notification message (supports {{name}}, {{email}})"
                              className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                            />
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
                              <input
                                value={node.config?.assignedTo || ''}
                                onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                  ...n,
                                  config: { ...n.config, assignedTo: e.target.value }
                                } : n))}
                                placeholder="Notify team member (optional)"
                                className="px-3 py-2 rounded-lg border border-slate-200 bg-white"
                              />
                              <label className="flex items-center gap-2 text-slate-600 font-medium cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={Boolean(node.config?.sendTelegram)}
                                  onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                                    ...n,
                                    config: { ...n.config, sendTelegram: e.target.checked }
                                  } : n))}
                                  className="accent-indigo-600"
                                />
                                Also notify via Telegram
                              </label>
                            </div>
                          </div>
                        )}

                        {(node.type === 'send_whatsapp' || node.type === 'generate_ai_email') && (
                          <input
                            value={node.config?.message || node.config?.prompt || ''}
                            onChange={e => setActionNodes(ns => ns.map(n => n.id === node.id ? {
                              ...n,
                              config: { ...n.config, message: e.target.value, prompt: e.target.value }
                            } : n))}
                            placeholder={
                              node.type === 'generate_ai_email'
                                ? 'Instructions for AI email...'
                                : 'WhatsApp message text (supports {{name}}, {{email}})'
                            }
                            className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white"
                          />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Step 5: Review & Preview Mode */}
              {builderStep === 5 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">Step 5: Review and preview your workflow</h4>
                      <p className="text-slate-500">Check the plain-language summary and run a safe simulation before saving.</p>
                    </div>
                    <button
                      type="button"
                      onClick={runBuilderPreview}
                      className="px-3.5 py-2 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 font-bold flex items-center gap-1.5"
                    >
                      <Eye className="w-3.5 h-3.5" /> Run Preview Simulation
                    </button>
                  </div>

                  <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                    <div><strong>Name:</strong> {wfName.trim() || '(Auto-named from trigger)'}</div>
                    <div><strong>When:</strong> {TRIGGER_OPTIONS.find(t => t.id === wfTrigger)?.label || wfTrigger}</div>
                    <div><strong>Condition:</strong> {useCondition ? `${conditionConfig.field} ${conditionConfig.operator.replace('_', ' ')} "${conditionConfig.value}"` : 'None (Runs for all matching triggers)'}</div>
                    <div>
                      <strong>Actions:</strong>{' '}
                      {actionNodes.map(n => ACTION_TYPES.find(a => a.id === n.type)?.label || n.type).join(' → ')}
                    </div>
                  </div>

                  {previewResult && (
                    <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 space-y-1.5">
                      <div className="font-bold text-emerald-900 flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Safe Preview Output
                      </div>
                      {previewResult.map((line, i) => (
                        <div key={i} className="text-emerald-800">{line}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Step 6: Save as Draft or Explicitly Activate */}
              {builderStep === 6 && (
                <div className="space-y-4">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 6: Save or Activate your workflow</h4>
                    <p className="text-slate-500">
                      Save as a Draft to keep editing later, or click Activate Workflow to confirm turning it on automatically.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-2.5">
                      <div className="font-bold text-slate-900">Save as Draft (Recommended)</div>
                      <p className="text-[11px] text-slate-500">Saves your workflow safely in Draft status. It won't run until you turn it on.</p>
                      <button
                        type="button"
                        disabled={savingWf}
                        onClick={() => handleSaveWorkflow(false)}
                        className="w-full py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 font-bold flex items-center justify-center gap-1.5"
                      >
                        <Save className="w-3.5 h-3.5" /> Save as Draft
                      </button>
                    </div>

                    <div className="p-4 rounded-xl border border-indigo-200 bg-indigo-50/60 space-y-2.5">
                      <div className="font-bold text-indigo-950">Activate Now</div>
                      <p className="text-[11px] text-indigo-800/80">
                        Starts running automatically whenever the trigger occurs. Requires a preview check and your confirmation.
                      </p>
                      {!previewResult && (
                        <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-[11px] flex items-center justify-between gap-2">
                          <span>Run a safe preview simulation before activating.</span>
                          <button
                            type="button"
                            onClick={() => setBuilderStep(5)}
                            className="px-2 py-1 rounded bg-white border border-amber-300 font-semibold text-amber-900 hover:bg-amber-100 shrink-0"
                          >
                            Go to Step 5
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={savingWf || !previewResult}
                        onClick={() => setConfirmState({
                          title: 'Activate this automation?',
                          description: `Once active, "${wfName.trim() || wfTrigger}" will run automatically whenever "${TRIGGER_OPTIONS.find(t => t.id === wfTrigger)?.label || wfTrigger}" happens.`,
                          confirmLabel: 'Confirm & Activate',
                          tone: 'primary',
                          onConfirm: () => handleSaveWorkflow(true)
                        })}
                        className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                      >
                        <Play className="w-3.5 h-3.5" /> Activate Workflow
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Builder Navigation Footer */}
              <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                <button
                  type="button"
                  disabled={builderStep === 1}
                  onClick={() => setBuilderStep(s => Math.max(1, s - 1))}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700 disabled:opacity-40"
                >
                  ← Previous
                </button>
                {builderStep < 6 && (
                  <button
                    type="button"
                    onClick={() => setBuilderStep(s => Math.min(6, s + 1))}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold"
                  >
                    Next Step →
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Saved Automations + Recent Runs */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="font-bold text-slate-900">Your Workflows</div>
              {automations.length === 0 ? (
                <div className="py-8 text-center space-y-2">
                  <GitBranch className="w-7 h-7 text-slate-300 mx-auto" />
                  <p className="text-slate-500 font-medium">No email automations yet.</p>
                  <button
                    type="button"
                    onClick={() => openGuidedBuilder()}
                    className="px-3.5 py-1.5 rounded-xl bg-indigo-600 text-white font-bold"
                  >
                    Create Your First Automation
                  </button>
                </div>
              ) : (
                automations.map(wf => {
                  const status = getAutomationStatusBadge(wf);
                  const trigLabel = TRIGGER_OPTIONS.find(t => t.id === wf.trigger_type)?.label || wf.trigger_type;
                  const condNodes = (wf.nodes || []).filter(n => n.type === 'condition');
                  const actNodes = (wf.nodes || []).filter(n => n.type !== 'condition');
                  const conditionSummary = condNodes.length > 0
                    ? condNodes.map(c => `${c.config?.field || c.config?.type || 'rule'} ${String(c.config?.operator || 'equals').replace('_', ' ')} "${c.config?.value ?? ''}"`).join('; ')
                    : 'Always run (no extra condition)';
                  const actionSummary = actNodes.length > 0
                    ? actNodes.map(a => ACTION_TYPES.find(t => t.id === a.type)?.label || a.label || a.type).join(' → ')
                    : 'No actions configured';
                  const sendingAcc = accounts.find(a => a.id === wf.account_id);
                  const needsEmailSender = actNodes.some(a => ['send_email', 'send_template', 'generate_ai_email', 'send_followup'].includes(a.type));
                  const sendingAccLabel = sendingAcc
                    ? `${getAccountDisplayName(sendingAcc)} (${sendingAcc.email_address})`
                    : needsEmailSender
                      ? (accounts[0] ? `Default (${getAccountDisplayName(accounts[0])})` : 'Default Connected Account')
                      : 'Not required (internal action)';
                  const lastRanLabel = wf.last_run_at ? new Date(wf.last_run_at).toLocaleString() : 'Never';
                  const mustTestFirst = wf.is_active !== 1 && Number(wf.run_count || 0) === 0 && !testedWfIds.has(wf.id);

                  return (
                    <div key={wf.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900">{wf.name}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${status.cls}`}>
                              {status.label}
                            </span>
                          </div>
                          {wf.description && <p className="text-[11px] text-slate-500 mt-0.5">{wf.description}</p>}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              if (wf.is_active) {
                                api.toggleEmailAutomation(wf.id).then(() => {
                                  onNotify('ok', `Paused "${wf.name}".`);
                                  loadAll();
                                });
                              } else if (mustTestFirst) {
                                setTestTargetWf(wf);
                                setTestContactEmail('');
                                setDryRunPreviewLog(null);
                                setTestBeforeActivateHint(true);
                              } else {
                                setConfirmState({
                                  title: `Activate "${wf.name}"?`,
                                  description: `This automation will start running automatically whenever "${trigLabel}" occurs.`,
                                  confirmLabel: 'Activate Workflow',
                                  tone: 'primary',
                                  onConfirm: async () => {
                                    await api.toggleEmailAutomation(wf.id);
                                    onNotify('ok', `"${wf.name}" is now Active!`);
                                    await loadAll();
                                  }
                                });
                              }
                            }}
                            className={`px-2.5 py-1 rounded-lg font-bold text-[11px] border ${
                              wf.is_active
                                ? 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
                                : 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'
                            }`}
                          >
                            {wf.is_active ? 'Pause' : mustTestFirst ? 'Test & Activate' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setTestTargetWf(wf);
                              setTestContactEmail('');
                              setDryRunPreviewLog(null);
                              setTestBeforeActivateHint(false);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:bg-indigo-50 text-indigo-700 font-semibold"
                          >
                            Test / Preview
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmState({
                              title: `Delete "${wf.name}"?`,
                              description: 'This removes the automation workflow and its run history.',
                              confirmLabel: 'Delete Workflow',
                              tone: 'danger',
                              onConfirm: async () => {
                                await api.deleteEmailAutomation(wf.id);
                                onNotify('ok', 'Automation deleted.');
                                await loadAll();
                              }
                            })}
                            className="text-slate-400 hover:text-rose-600 p-1"
                            title="Delete Automation"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] bg-white border border-slate-200/80 rounded-lg p-2.5 text-slate-600">
                        <div><strong className="text-slate-800">Trigger:</strong> {trigLabel}</div>
                        <div><strong className="text-slate-800">Condition:</strong> {conditionSummary}</div>
                        <div className="sm:col-span-2"><strong className="text-slate-800">Actions:</strong> {actionSummary}</div>
                        <div><strong className="text-slate-800">Sending Account:</strong> {sendingAccLabel}</div>
                        <div><strong className="text-slate-800">Last Ran:</strong> {lastRanLabel} · <strong className="text-slate-800">Runs:</strong> {wf.run_count || 0}</div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="font-bold text-slate-900">Recent Automation Runs ({runs.length})</div>
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {runs.length === 0 ? (
                  <p className="text-slate-400 py-8 text-center">No workflow runs recorded yet.</p>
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
              placeholder="Enter contact email to enroll in a sequence..."
              className="px-3 py-2 rounded-xl border border-slate-200 w-72"
            />
            <button
              type="button"
              onClick={() => setShowSeqForm(s => !s)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> Create Email Sequence
            </button>
          </div>

          {showSeqForm && (
            <form onSubmit={handleCreateSequence} className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input required value={seqForm.name} onChange={e => setSeqForm(f => ({ ...f, name: e.target.value }))} placeholder="Sequence Name (e.g. Onboarding Series)" className="px-3 py-2 rounded-xl border border-slate-200 font-semibold" />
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
                  {accounts.map(a => <option key={a.id} value={a.id}>{getAccountDisplayName(a)} ({a.email_address})</option>)}
                </select>
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_reply} onChange={e => setSeqForm(f => ({ ...f, stop_on_reply: e.target.checked }))} />
                  <span>Stop when they reply</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_converted} onChange={e => setSeqForm(f => ({ ...f, stop_on_converted: e.target.checked }))} />
                  <span>Stop when converted</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={seqForm.stop_on_unsubscribe} onChange={e => setSeqForm(f => ({ ...f, stop_on_unsubscribe: e.target.checked }))} />
                  <span>Stop if unsubscribed</span>
                </label>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-700">Sequence Emails</span>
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
              <button type="submit" className="px-5 py-2 bg-indigo-600 text-white rounded-xl font-bold">Save Email Sequence</button>
            </form>
          )}

          <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            {sequences.length === 0 ? (
              <p className="text-slate-400 py-8 text-center">No email sequences created yet.</p>
            ) : (
              sequences.map(s => (
                <div key={s.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900">{s.name}</span>
                      <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-bold uppercase">{s.sequence_type}</span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {s.steps?.length || 0} steps · Enrolled: {s.enrolled_count} · Completed: {s.completed_count} · Replies: {s.replied_count}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        if (!enrollTargetEmail.trim()) {
                          onNotify('err', 'Enter a contact email in the box above first.');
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
                      type="button"
                      onClick={async () => { await api.toggleEmailSequence(s.id); await loadAll(); }}
                      className={`px-2 py-1 rounded-lg font-bold text-[10px] uppercase ${s.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                    >
                      {s.is_active ? 'Active' : 'Paused'}
                    </button>
                    <button type="button" onClick={async () => { await api.deleteEmailSequence(s.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600 p-1">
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
              onNotify('ok', 'Follow-up rule saved!');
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
            <input required value={fuForm.subject_template} onChange={e => setFuForm(f => ({ ...f, subject_template: e.target.value }))} placeholder="Subject" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <textarea rows={3} required value={fuForm.body_template} onChange={e => setFuForm(f => ({ ...f, body_template: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={fuForm.use_ai} onChange={e => setFuForm(f => ({ ...f, use_ai: e.target.checked }))} /> AI Personalize</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={fuForm.working_hours_only} onChange={e => setFuForm(f => ({ ...f, working_hours_only: e.target.checked }))} /> Business Hours Only</label>
            </div>
            <button type="submit" className="w-full py-2 bg-indigo-600 text-white rounded-xl font-bold">Save Follow-Up Rule</button>
          </form>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-900">Active Follow-Up Rules ({followupRules.length})</span>
              <button
                type="button"
                onClick={async () => {
                  const res = await api.runEmailFollowupsNow();
                  onNotify('ok', `Follow-up check complete (${res.sent || 0} sent).`);
                  await loadAll();
                }}
                className="px-3 py-1.5 rounded-xl bg-slate-900 text-white font-semibold flex items-center gap-1"
              >
                <Play className="w-3 h-3" /> Check &amp; Send Now
              </button>
            </div>
            {followupRules.map(r => (
              <div key={r.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between">
                <div>
                  <div className="font-bold text-slate-800">{r.name}</div>
                  <div className="text-[11px] text-slate-500">Scenario: {r.scenario} · Wait: {r.delay_hours}h · Max: {r.max_followups} · Sent: {r.triggered_count}</div>
                </div>
                <button type="button" onClick={async () => { await api.deleteEmailFollowup(r.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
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
              onNotify('ok', 'Event email rule saved!');
              await loadAll();
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-4 space-y-3"
          >
            <div className="font-bold text-slate-900">New Event Alert Email</div>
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
            <input required value={evtForm.subject_template} onChange={e => setEvtForm(f => ({ ...f, subject_template: e.target.value }))} placeholder="Subject" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <textarea rows={3} required value={evtForm.body_html_template} onChange={e => setEvtForm(f => ({ ...f, body_html_template: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <button type="submit" className="w-full py-2 bg-indigo-600 text-white rounded-xl font-bold">Add Event Rule</button>
          </form>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
            <div className="font-bold text-slate-900">Configured Event Emails</div>
            {eventRules.map(rule => (
              <div key={rule.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
                <div>
                  <div className="font-bold text-slate-900">{rule.name}</div>
                  <div className="text-[11px] text-slate-500">
                    Event: <span className="font-mono text-indigo-700">{rule.event_type}</span> · Sent: {rule.trigger_count} · Last: {rule.last_status || 'never'}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      await api.saveEmailEventRule({ id: rule.id, is_enabled: rule.is_enabled ? 0 : 1 });
                      await loadAll();
                    }}
                    className={`px-2 py-1 rounded-lg font-bold text-[10px] uppercase ${rule.is_enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                  >
                    {rule.is_enabled ? 'Enabled' : 'Disabled'}
                  </button>
                  <button type="button" onClick={async () => { await api.deleteEmailEventRule(rule.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5. FOLLOW-UP TASKS */}
      {subTab === 'tasks' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-900">Follow-up Tasks from Emails &amp; AI Assistant</span>
            <button type="button" onClick={loadAll} className="p-1.5 rounded-lg border border-slate-200"><RefreshCw className="w-3.5 h-3.5" /></button>
          </div>
          {tasks.length === 0 ? (
            <p className="text-slate-400 py-8 text-center">No tasks yet. Use "Find Action Items" or "Create Follow-up Task" inside the Inbox.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {tasks.map(t => (
                <div key={t.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className={`font-bold ${t.status === 'done' ? 'line-through text-slate-400' : 'text-slate-900'}`}>{t.title}</div>
                    <div className="text-[11px] text-slate-500">{t.contact_email || ''} {t.description ? `· ${t.description}` : ''}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await api.updateEmailTask(t.id, { status: t.status === 'done' ? 'open' : 'done' });
                        await loadAll();
                      }}
                      className={`px-2.5 py-1 rounded-lg font-semibold ${t.status === 'done' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}
                    >
                      {t.status === 'done' ? 'Completed' : 'Mark Done'}
                    </button>
                    <button type="button" onClick={async () => { await api.deleteEmailTask(t.id); await loadAll(); }} className="text-slate-400 hover:text-rose-600">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Test / Preview Modal for Existing Workflows */}
      {testTargetWf && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-lg p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Test &amp; Preview: {testTargetWf.name}</h3>
                <p className="text-slate-500">Preview the steps safely or run a test with an email address.</p>
              </div>
              <button type="button" onClick={() => setTestTargetWf(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            {testBeforeActivateHint && (
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px]">
                Run a <strong>Preview (Dry Run)</strong> or <strong>Live Test</strong> first before activating this Draft workflow.
              </div>
            )}

            <div className="space-y-2 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
              <div className="font-bold text-slate-800">Workflow Outline</div>
              <div className="text-slate-600">
                Trigger: <strong>{TRIGGER_OPTIONS.find(t => t.id === testTargetWf.trigger_type)?.label || testTargetWf.trigger_type}</strong>
              </div>
              <div className="space-y-1">
                {(testTargetWf.nodes || []).map((n, idx) => (
                  <div key={n.id || idx} className="text-[11px] text-slate-700">
                    {idx + 1}. {ACTION_TYPES.find(a => a.id === n.type)?.label || n.type}
                    {n.config?.subject ? ` — "${n.config.subject}"` : ''}
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <label className="font-semibold text-slate-700 block">Test Contact Email (for Live Test)</label>
              <input
                type="email"
                value={testContactEmail}
                onChange={e => setTestContactEmail(e.target.value)}
                placeholder="test@example.com"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>

            {dryRunPreviewLog && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 space-y-1">
                {dryRunPreviewLog.map((line, idx) => (
                  <div key={idx}>{line}</div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={runningTest}
                onClick={async () => {
                  setRunningTest(true);
                  try {
                    const out: any = await api.triggerEmailAutomation(testTargetWf.id, {
                      dryRun: true,
                      email: testContactEmail.trim() || 'preview@example.com'
                    });
                    const apiSteps = Array.isArray(out?.steps) ? out.steps : out?.preview?.steps;
                    if (Array.isArray(apiSteps)) {
                      setDryRunPreviewLog([
                        `Preview simulation for "${testTargetWf.name}" (no real emails sent):`,
                        ...apiSteps.map((s: any, idx: number) =>
                          `Step ${s.step || idx + 1}: ${s.detail || s.label}${s.outcome === 'skipped' || s.conditionMatched === false ? ' [skipped]' : ''}`
                        )
                      ]);
                    } else {
                      const steps = (testTargetWf.nodes || []).map((n, idx) =>
                        `Step ${idx + 1}: Would execute "${ACTION_TYPES.find(a => a.id === n.type)?.label || n.type}" for ${testContactEmail.trim() || 'sample@example.com'}.`
                      );
                      setDryRunPreviewLog([
                        `Preview simulation for "${testTargetWf.name}" (no real emails sent):`,
                        ...steps
                      ]);
                    }
                    setTestedWfIds(prev => new Set(prev).add(testTargetWf.id));
                    setTestBeforeActivateHint(false);
                  } catch {
                    const steps = (testTargetWf.nodes || []).map((n, idx) =>
                      `Step ${idx + 1}: Would execute "${ACTION_TYPES.find(a => a.id === n.type)?.label || n.type}" for ${testContactEmail.trim() || 'sample@example.com'}.`
                    );
                    setDryRunPreviewLog([
                      `Preview simulation for "${testTargetWf.name}" (no real emails sent):`,
                      ...steps
                    ]);
                    setTestedWfIds(prev => new Set(prev).add(testTargetWf.id));
                    setTestBeforeActivateHint(false);
                  } finally {
                    setRunningTest(false);
                  }
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5"
              >
                <Eye className="w-3.5 h-3.5" /> Preview (Dry Run)
              </button>
              <button
                type="button"
                disabled={runningTest || !testContactEmail.trim()}
                onClick={async () => {
                  setRunningTest(true);
                  try {
                    await api.triggerEmailAutomation(testTargetWf.id, { email: testContactEmail.trim() });
                    setTestedWfIds(prev => new Set(prev).add(testTargetWf.id));
                    setTestBeforeActivateHint(false);
                    onNotify('ok', `Test run triggered for ${testContactEmail.trim()}.`);
                    setTestTargetWf(null);
                    await loadAll();
                  } catch (err: any) {
                    onNotify('err', err.message || 'Test run failed');
                  } finally {
                    setRunningTest(false);
                  }
                }}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5 disabled:opacity-50"
              >
                {runningTest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                Run Live Test
              </button>
              {testTargetWf.is_active !== 1 && (testedWfIds.has(testTargetWf.id) || Number(testTargetWf.run_count || 0) > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    const wfToActivate = testTargetWf;
                    setTestTargetWf(null);
                    setConfirmState({
                      title: `Activate "${wfToActivate.name}"?`,
                      description: `This automation will start running automatically whenever "${TRIGGER_OPTIONS.find(t => t.id === wfToActivate.trigger_type)?.label || wfToActivate.trigger_type}" occurs.`,
                      confirmLabel: 'Confirm & Activate',
                      tone: 'primary',
                      onConfirm: async () => {
                        await api.toggleEmailAutomation(wfToActivate.id);
                        onNotify('ok', `"${wfToActivate.name}" is now Active!`);
                        await loadAll();
                      }
                    });
                  }}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center gap-1.5"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Activate Workflow
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        tone={confirmState?.tone || 'primary'}
        busy={confirmBusy}
        onCancel={() => setConfirmState(null)}
        onConfirm={async () => {
          if (!confirmState) return;
          setConfirmBusy(true);
          try {
            await confirmState.onConfirm();
            setConfirmState(null);
          } catch (err: any) {
            onNotify('err', err.message || 'Action failed');
          } finally {
            setConfirmBusy(false);
          }
        }}
      />
    </div>
  );
};
