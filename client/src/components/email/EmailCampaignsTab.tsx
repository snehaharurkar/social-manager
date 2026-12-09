import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Edit2,
  Eye,
  LayoutTemplate,
  Loader2,
  Mail,
  Monitor,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Save,
  Search,
  Send,
  Smartphone,
  Sparkles,
  Trash2,
  Users
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailCampaign, EmailContact, EmailTemplate } from '../../types';
import {
  filterRecipientContacts,
  normalizeRecipientContacts,
  paginateRecipientContacts,
  setRecipientSelection,
  type RecipientContact
} from './recipientSelection';
import { ConfirmDialog, InfoHint, cleanTextValue, getAccountDisplayName } from './emailUiUtils';

interface SectionBlock {
  id: string;
  kind: 'header' | 'text' | 'button' | 'image' | 'divider' | 'columns' | 'footer';
  heading?: string;
  text?: string;
  ctaText?: string;
  ctaUrl?: string;
  imageUrl?: string;
  leftText?: string;
  rightText?: string;
}

function compileBlocksToEmailHtml(blocks: SectionBlock[], brand: { primaryColor: string; bgColor: string; logoUrl?: string; fontFamily: string }) {
  const rows = blocks.map(b => {
    switch (b.kind) {
      case 'header':
        return `<tr><td style="background-color:${brand.primaryColor};padding:24px 32px;color:#ffffff;">${brand.logoUrl ? `<img src="${brand.logoUrl}" alt="Logo" style="max-height:36px;margin-bottom:8px;display:block;" />` : ''}<h1 style="margin:0;font-size:22px;line-height:28px;font-weight:bold;">${b.heading || 'Announcement'}</h1></td></tr>`;
      case 'text':
        return `<tr><td style="padding:14px 32px;color:#1e293b;font-size:15px;line-height:24px;">${String(b.text || '').replace(/\n/g, '<br/>')}</td></tr>`;
      case 'button':
        return `<tr><td style="padding:16px 32px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background-color:${brand.primaryColor};border-radius:6px;padding:12px 24px;"><a href="${b.ctaUrl || 'https://example.com'}" style="color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;">${b.ctaText || 'Click Here'}</a></td></tr></table></td></tr>`;
      case 'image':
        return b.imageUrl ? `<tr><td style="padding:12px 32px;"><img src="${b.imageUrl}" alt="" style="max-width:100%;height:auto;border-radius:6px;display:block;" /></td></tr>` : '';
      case 'divider':
        return `<tr><td style="padding:12px 32px;"><hr style="border:none;border-top:1px solid #e2e8f0;margin:0;" /></td></tr>`;
      case 'columns':
        return `<tr><td style="padding:12px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="50%" valign="top" style="padding-right:10px;font-size:13px;line-height:20px;color:#334155;">${b.leftText || ''}</td><td width="50%" valign="top" style="padding-left:10px;font-size:13px;line-height:20px;color:#334155;">${b.rightText || ''}</td></tr></table></td></tr>`;
      case 'footer':
        return `<tr><td style="padding:20px 32px;background-color:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">${b.text || 'Sent via SocialManager'}</td></tr>`;
      default:
        return '';
    }
  }).join('\n');

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${brand.bgColor};padding:24px 0;font-family:${brand.fontFamily};"><tr><td align="center"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">${rows}</table></td></tr></table>`;
}

function getCampaignStatusBadge(c: EmailCampaign) {
  switch (c.status) {
    case 'completed':
      return { label: 'Completed', cls: 'bg-emerald-100 text-emerald-800' };
    case 'running':
    case 'queued':
      return { label: 'Sending', cls: 'bg-sky-100 text-sky-800' };
    case 'scheduled':
      return { label: 'Scheduled', cls: 'bg-indigo-100 text-indigo-800' };
    case 'paused':
      return { label: 'Paused', cls: 'bg-amber-100 text-amber-800' };
    case 'failed':
      return { label: 'Failed', cls: 'bg-rose-100 text-rose-800' };
    default: {
      const isReady = Boolean(c.subject?.trim() && c.body_html?.trim() && Number(c.total_recipients || 0) > 0);
      return isReady
        ? { label: 'Ready', cls: 'bg-teal-100 text-teal-800' }
        : { label: 'Draft', cls: 'bg-slate-100 text-slate-700' };
    }
  }
}

const WIZARD_STEPS = [
  { step: 1, title: 'Name & Type' },
  { step: 2, title: 'Email Account' },
  { step: 3, title: 'Recipients' },
  { step: 4, title: 'Compose' },
  { step: 5, title: 'Preview' },
  { step: 6, title: 'Test Email' },
  { step: 7, title: 'Confirm & Send' }
];

interface EmailCampaignsTabProps {
  accounts: EmailAccount[];
  lists: any[];
  segments: any[];
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  initialAction?: string | null;
  onClearInitialAction?: () => void;
  onTestEmailSent?: () => void;
}

export const EmailCampaignsTab: React.FC<EmailCampaignsTabProps> = ({
  accounts,
  lists,
  segments,
  onNotify,
  initialAction,
  onClearInitialAction,
  onTestEmailSent
}) => {
  const [subMode, setSubMode] = useState<'campaigns' | 'templates'>('campaigns');
  const [campaigns, setCampaigns] = useState<EmailCampaign[]>([]);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [loading, setLoading] = useState(true);

  // Guided 7-Step Campaign Wizard State
  const [editingCampId, setEditingCampId] = useState<number | null>(null);
  const [showCampForm, setShowCampForm] = useState(false);
  const [wizardStep, setWizardStep] = useState(1);
  const [campForm, setCampForm] = useState({
    name: '',
    campaign_type: 'newsletter',
    account_id: accounts[0]?.id || '',
    template_id: '',
    subject: '',
    preheader: '',
    body_html: '<p>Hi {{name}},</p><p>Share your update here.</p>',
    list_id: '',
    segment_id: '',
    exclude_unsubscribed: true,
    track_opens: true,
    track_clicks: true,
    scheduled_at: '',
    repeat_interval: 'none'
  });

  const [wizardTestEmail, setWizardTestEmail] = useState('');
  const [wizardTestSentTo, setWizardTestSentTo] = useState<string | null>(null);
  const [sendingWizardTest, setSendingWizardTest] = useState(false);
  const [savingCampaign, setSavingCampaign] = useState(false);
  const [dispatchActionChoice, setDispatchActionChoice] = useState<'send_now' | 'schedule'>('send_now');
  const [wizardPreviewDevice, setWizardPreviewDevice] = useState<'desktop' | 'mobile'>('desktop');

  const [testEmailTarget, setTestEmailTarget] = useState('');
  const [sendingTestId, setSendingTestId] = useState<number | null>(null);
  const [recipientsModalCamp, setRecipientsModalCamp] = useState<EmailCampaign | null>(null);
  const [recipientsList, setRecipientsList] = useState<any[]>([]);
  const [recipientCandidates, setRecipientCandidates] = useState<EmailContact[]>([]);
  const [selectedRecipients, setSelectedRecipients] = useState<Map<string, RecipientContact>>(new Map());
  const [recipientSearch, setRecipientSearch] = useState('');
  const [recipientPage, setRecipientPage] = useState(0);
  const [recipientsLoading, setRecipientsLoading] = useState(false);
  const [dispatchPreview, setDispatchPreview] = useState<{
    campaign: EmailCampaign;
    recipients: any[];
    action?: 'send_now' | 'schedule';
    scheduledAt?: string;
  } | null>(null);
  const [deleteCampaignTarget, setDeleteCampaignTarget] = useState<EmailCampaign | null>(null);
  const [confirmingDispatch, setConfirmingDispatch] = useState(false);

  // Template Builder State
  const [tplCategoryFilter, setTplCategoryFilter] = useState('all');
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [tplForm, setTplForm] = useState({
    id: 0,
    name: '',
    category: 'newsletter',
    subject: 'Exciting update for {{name}}',
    preheader: '',
    body_html: ''
  });
  const [brandCfg, setBrandCfg] = useState({ primaryColor: '#4f46e5', bgColor: '#f8fafc', logoUrl: '', fontFamily: 'Arial, Helvetica, sans-serif' });
  const [blocks, setBlocks] = useState<SectionBlock[]>([
    { id: 'b1', kind: 'header', heading: 'Monthly Product Update' },
    { id: 'b2', kind: 'text', text: 'Hi {{name}},\n\nHere is what is new this month for {{company}}.' },
    { id: 'b3', kind: 'button', ctaText: 'Explore Features', ctaUrl: 'https://example.com' },
    { id: 'b4', kind: 'footer', text: 'Questions? Reply directly to this email anytime.' }
  ]);
  const [aiTplPrompt, setAiTplPrompt] = useState('');
  const [generatingTpl, setGeneratingTpl] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      const [cRows, tRows] = await Promise.all([api.getEmailCampaigns(), api.getEmailTemplates()]);
      setCampaigns(cRows);
      setTemplates(tRows);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const openNewCampaignWizard = () => {
    setSubMode('campaigns');
    setEditingCampId(null);
    setWizardStep(1);
    setWizardTestSentTo(null);
    setDispatchActionChoice('send_now');
    setCampForm({
      name: '',
      campaign_type: 'newsletter',
      account_id: accounts.find(a => a.is_default)?.id || accounts[0]?.id || '',
      template_id: '',
      subject: '',
      preheader: '',
      body_html: '<p>Hi {{name}},</p><p>Write your campaign message here.</p>',
      list_id: '',
      segment_id: '',
      exclude_unsubscribed: true,
      track_opens: true,
      track_clicks: true,
      scheduled_at: '',
      repeat_interval: 'none'
    });
    setSelectedRecipients(new Map());
    setRecipientSearch('');
    setRecipientPage(0);
    setShowCampForm(true);
  };

  useEffect(() => {
    if (initialAction === 'new-campaign') {
      openNewCampaignWizard();
      onClearInitialAction?.();
    }
  }, [initialAction]);

  useEffect(() => {
    if (!showCampForm) return;
    let active = true;
    setRecipientsLoading(true);
    const params: Record<string, string> = { campaignEligible: 'true' };
    if (campForm.list_id) params.listId = campForm.list_id;
    if (campForm.segment_id) params.segmentId = campForm.segment_id;
    api.getEmailContacts(params)
      .then((rows) => {
        if (active) setRecipientCandidates(normalizeRecipientContacts(rows));
      })
      .catch((err: any) => {
        if (active) onNotify('err', err.message || 'Failed to load eligible recipients.');
      })
      .finally(() => {
        if (active) setRecipientsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [showCampForm, campForm.list_id, campForm.segment_id]);

  const loadAllCampaignRecipients = async (campaignId: number) => {
    const rows: any[] = [];
    let offset = 0;
    let total = 0;
    do {
      const page = await api.getCampaignRecipientsPage(campaignId, 500, offset);
      if (page.recipients.length === 0) break;
      rows.push(...page.recipients);
      total = page.total;
      offset += page.recipients.length;
    } while (offset < total && offset > 0);
    return rows;
  };

  const openDispatchPreview = async (campaign: EmailCampaign) => {
    try {
      const recipients = await loadAllCampaignRecipients(campaign.id);
      const pending = recipients.filter((recipient) =>
        recipient.status === 'pending' && String(recipient.email || '').trim()
      );
      if (pending.length === 0) {
        onNotify('err', 'This campaign has no pending recipients. Edit the campaign and select eligible recipients in Step 3.');
        return;
      }
      setDispatchPreview({ campaign, recipients: pending, action: 'send_now' });
    } catch (err: any) {
      onNotify('err', err.message || 'Failed to load the campaign recipient preview.');
    }
  };

  const confirmCampaignDispatch = async () => {
    if (!dispatchPreview) return;
    setConfirmingDispatch(true);
    try {
      const action = dispatchPreview.action || 'send_now';
      await api.dispatchEmailCampaign(dispatchPreview.campaign.id, {
        action,
        ...(action === 'schedule' && dispatchPreview.scheduledAt ? { scheduled_at: dispatchPreview.scheduledAt } : {}),
        explicit_recipients: dispatchPreview.recipients.map((recipient) => ({ email: recipient.email }))
      });
      onNotify(
        'ok',
        action === 'schedule'
          ? `Campaign "${dispatchPreview.campaign.name}" scheduled for ${dispatchPreview.recipients.length} recipient(s).`
          : `Campaign "${dispatchPreview.campaign.name}" queued for ${dispatchPreview.recipients.length} recipient(s).`
      );
      setDispatchPreview(null);
      setShowCampForm(false);
      setEditingCampId(null);
      await loadData();
    } catch (err: any) {
      onNotify('err', err.message || 'Failed to queue the campaign.');
    } finally {
      setConfirmingDispatch(false);
    }
  };

  useEffect(() => {
    if (!tplForm.body_html) {
      setTplForm(f => ({ ...f, body_html: compileBlocksToEmailHtml(blocks, brandCfg) }));
    }
  }, []);

  const syncBlocksToHtml = (nextBlocks: SectionBlock[], nextBrand = brandCfg) => {
    setBlocks(nextBlocks);
    setBrandCfg(nextBrand);
    setTplForm(f => ({ ...f, body_html: compileBlocksToEmailHtml(nextBlocks, nextBrand) }));
  };

  const saveDraftCampaign = async (includeScheduledAt = false): Promise<EmailCampaign> => {
    const saved = await api.saveEmailCampaign({
      id: editingCampId || undefined,
      ...campForm,
      explicit_recipients: Array.from(selectedRecipients.values()).map(({ email, name, company }) => ({ email, name, company })),
      account_id: campForm.account_id || null,
      template_id: campForm.template_id ? Number(campForm.template_id) : null,
      list_id: campForm.list_id ? Number(campForm.list_id) : null,
      segment_id: campForm.segment_id ? Number(campForm.segment_id) : null,
      scheduled_at: includeScheduledAt && campForm.scheduled_at ? new Date(campForm.scheduled_at).toISOString() : null
    });
    if (!editingCampId && saved?.id) {
      setEditingCampId(Number(saved.id));
    }
    return saved;
  };

  const handleSaveDraftAndClose = async () => {
    if (!campForm.name.trim() || !campForm.subject.trim() || !campForm.body_html.trim()) {
      onNotify('err', 'Add a campaign name, subject line, and email content before saving.');
      return;
    }
    setSavingCampaign(true);
    try {
      await saveDraftCampaign(false);
      onNotify('ok', editingCampId ? 'Campaign draft updated (not sent).' : 'Campaign saved as draft (not sent).');
      setShowCampForm(false);
      setEditingCampId(null);
      await loadData();
    } catch (err: any) {
      onNotify('err', err.message || 'Could not save campaign');
    } finally {
      setSavingCampaign(false);
    }
  };

  const handleWizardSendTest = async () => {
    if (!wizardTestEmail.trim()) {
      onNotify('err', 'Enter an email address to receive the test email.');
      return;
    }
    if (!campForm.name.trim() || !campForm.subject.trim() || !campForm.body_html.trim()) {
      onNotify('err', 'Complete campaign name, subject, and email content before sending a test.');
      return;
    }
    setSendingWizardTest(true);
    try {
      const saved = await saveDraftCampaign(false);
      await api.sendTestEmailCampaign(Number(saved.id), wizardTestEmail.trim(), campForm.account_id || undefined);
      setWizardTestSentTo(wizardTestEmail.trim());
      onTestEmailSent?.();
      onNotify('ok', `Test email sent to ${wizardTestEmail.trim()}. Real recipients were not contacted.`);
      await loadData();
    } catch (err: any) {
      onNotify('err', err.message || 'Test email failed.');
    } finally {
      setSendingWizardTest(false);
    }
  };

  const handleWizardPrepareDispatch = async () => {
    if (selectedRecipients.size === 0) {
      onNotify('err', 'Go to Step 3 and select at least 1 recipient before sending.');
      return;
    }
    if (!campForm.name.trim() || !campForm.subject.trim() || !campForm.body_html.trim()) {
      onNotify('err', 'Complete campaign name, subject, and email content first.');
      return;
    }
    if (dispatchActionChoice === 'schedule') {
      if (!campForm.scheduled_at || new Date(campForm.scheduled_at).getTime() <= Date.now()) {
        onNotify('err', 'Choose a future date and time to schedule this campaign.');
        return;
      }
    }
    setSavingCampaign(true);
    try {
      const saved = await saveDraftCampaign(false);
      const selectedArray = Array.from(selectedRecipients.values());
      setDispatchPreview({
        campaign: saved,
        recipients: selectedArray,
        action: dispatchActionChoice,
        scheduledAt: dispatchActionChoice === 'schedule' ? new Date(campForm.scheduled_at).toISOString() : undefined
      });
    } catch (err: any) {
      onNotify('err', err.message || 'Could not prepare campaign.');
    } finally {
      setSavingCampaign(false);
    }
  };

  const handleApplyTemplateToCampaign = (tplId: string) => {
    const t = templates.find(x => String(x.id) === tplId);
    if (!t) return;
    setCampForm(f => ({
      ...f,
      template_id: tplId,
      subject: f.subject || t.subject || '',
      preheader: f.preheader || t.preheader || '',
      body_html: t.body_html
    }));
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.saveEmailTemplate({
        id: tplForm.id || undefined,
        name: tplForm.name || `Template ${Date.now()}`,
        category: tplForm.category,
        subject: tplForm.subject,
        preheader: tplForm.preheader,
        body_html: tplForm.body_html || compileBlocksToEmailHtml(blocks, brandCfg),
        blocks_json: blocks,
        brand_config_json: brandCfg
      });
      onNotify('ok', 'Email template saved!');
      setTplForm(f => ({ ...f, id: 0, name: '' }));
      await loadData();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleAiGenerateTemplate = async () => {
    setGeneratingTpl(true);
    try {
      const generated = await api.emailAiGenerateTemplate({
        prompt: aiTplPrompt || `Create a ${tplForm.category} email layout`,
        category: tplForm.category,
        primaryColor: brandCfg.primaryColor
      });
      setTplForm(f => ({
        ...f,
        name: generated.name || f.name,
        subject: generated.subject || f.subject,
        preheader: generated.preheader || f.preheader,
        body_html: generated.bodyHtml
      }));
      onNotify('ok', 'Generated email template!');
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setGeneratingTpl(false);
    }
  };

  const filteredTemplates = tplCategoryFilter === 'all'
    ? templates
    : templates.filter(t => t.category === tplCategoryFilter);
  const filteredRecipientCandidates = filterRecipientContacts(recipientCandidates, recipientSearch);
  const recipientPageSize = 25;
  const pagedRecipientCandidates = paginateRecipientContacts(filteredRecipientCandidates, recipientPage, recipientPageSize);
  const recipientPageCount = Math.max(1, Math.ceil(filteredRecipientCandidates.length / recipientPageSize));

  const selectedAccountObj = accounts.find(a => a.id === campForm.account_id) || accounts.find(a => a.is_default === 1) || accounts[0];

  const canAdvanceFromStep = (step: number) => {
    if (step === 1) return Boolean(campForm.name.trim());
    if (step === 4) return Boolean(campForm.subject.trim() && campForm.body_html.trim());
    return true;
  };

  return (
    <div className="space-y-5">
      {/* Header Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSubMode('campaigns')}
            className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 ${
              subMode === 'campaigns' ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700'
            }`}
          >
            <Send className="w-3.5 h-3.5" /> Campaigns ({campaigns.length})
          </button>
          <button
            type="button"
            onClick={() => setSubMode('templates')}
            className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 ${
              subMode === 'templates' ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-700'
            }`}
          >
            <LayoutTemplate className="w-3.5 h-3.5" /> Email Templates ({templates.length})
          </button>
        </div>

        {subMode === 'campaigns' && (
          <button
            type="button"
            onClick={openNewCampaignWizard}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> Create Campaign
          </button>
        )}
      </div>

      {/* SUB-MODE 1: CAMPAIGNS + GUIDED 7-STEP BUILDER */}
      {subMode === 'campaigns' && (
        <div className="space-y-4">
          {showCampForm && (
            <div className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-5 text-xs shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    {editingCampId ? 'Edit Campaign' : 'Guided Campaign Builder'}
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Follow each step below. Nothing is sent until you confirm on the final step.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={savingCampaign}
                    onClick={handleSaveDraftAndClose}
                    className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1"
                  >
                    <Save className="w-3.5 h-3.5" /> Save as Draft
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCampForm(false)}
                    className="text-slate-400 hover:text-slate-700 px-1.5 py-1"
                    aria-label="Close campaign builder"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* 7-Step Stepper */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1.5">
                {WIZARD_STEPS.map(s => {
                  const active = wizardStep === s.step;
                  const completed = wizardStep > s.step;
                  return (
                    <button
                      key={s.step}
                      type="button"
                      onClick={() => setWizardStep(s.step)}
                      className={`px-2.5 py-2 rounded-xl border text-left transition flex items-center gap-1.5 ${
                        active
                          ? 'bg-indigo-600 border-indigo-600 text-white'
                          : completed
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <span className={`w-5 h-5 rounded-full text-[10px] font-bold flex items-center justify-center shrink-0 ${
                        active ? 'bg-white text-indigo-600' : completed ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-700'
                      }`}>
                        {s.step}
                      </span>
                      <span className="font-semibold truncate">{s.title}</span>
                    </button>
                  );
                })}
              </div>

              {/* STEP 1: Campaign Name & Type */}
              {wizardStep === 1 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 1: Name your campaign</h4>
                    <p className="text-slate-500">Give your campaign a clear name for your reports, and choose what kind of email you're sending.</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Campaign Name *</label>
                      <input
                        required
                        value={campForm.name}
                        onChange={e => setCampForm(f => ({ ...f, name: e.target.value }))}
                        placeholder="e.g. Monthly Product Newsletter"
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200"
                      />
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Campaign Type</label>
                      <select
                        value={campForm.campaign_type}
                        onChange={e => setCampForm(f => ({ ...f, campaign_type: e.target.value }))}
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-white"
                      >
                        <option value="newsletter">Newsletter — Regular updates &amp; tips</option>
                        <option value="announcement">Announcement — News or event invite</option>
                        <option value="promotional">Promotion — Special offer or discount</option>
                        <option value="product_update">Product Update — New features</option>
                        <option value="onboarding">Onboarding — Welcome &amp; getting started</option>
                        <option value="outreach">Personal Outreach — 1-to-many follow-up</option>
                      </select>
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 2: Select Email Account */}
              {wizardStep === 2 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 2: Choose which email account sends this campaign</h4>
                    <p className="text-slate-500">Recipients will see this email address in their inbox and replies will go here.</p>
                  </div>
                  {accounts.length === 0 ? (
                    <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>No email accounts connected yet. Connect Gmail, Outlook, or SMTP in Settings before sending.</span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {accounts.map(a => {
                        const selected = campForm.account_id === a.id;
                        return (
                          <button
                            key={a.id}
                            type="button"
                            onClick={() => setCampForm(f => ({ ...f, account_id: a.id }))}
                            className={`p-3.5 rounded-xl border text-left transition ${
                              selected ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-indigo-300'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-bold text-slate-900">{getAccountDisplayName(a)}</span>
                              {a.is_default === 1 && (
                                <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-[10px] font-bold">Default</span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 mt-0.5">{a.email_address}</div>
                            <div className="text-[10px] text-slate-400 mt-1">
                              Daily limit: {a.sent_today}/{a.daily_limit} used today
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* STEP 3: Select Recipients or Contact List */}
              {wizardStep === 3 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 3: Choose your recipients</h4>
                    <p className="text-slate-500">Filter by a contact list or segment, then pick the exact people who should receive this email.</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Filter by Contact List</label>
                      <select
                        value={campForm.list_id}
                        onChange={e => setCampForm(f => ({ ...f, list_id: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        <option value="">All Subscribed Contacts</option>
                        {lists.map(l => (
                          <option key={l.id} value={l.id}>{l.name} ({l.member_count || 0})</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Or Filter by Smart Segment</label>
                      <select
                        value={campForm.segment_id}
                        onChange={e => setCampForm(f => ({ ...f, segment_id: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        <option value="">No Segment Filter</option>
                        {segments.map(s => (
                          <option key={s.id} value={s.id}>{s.name} ({s.matchingCount || 0})</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <section className="rounded-xl border border-slate-200 p-3.5 space-y-3" aria-label="Campaign recipient selection">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h4 className="font-bold text-slate-800">Selected Recipients: {selectedRecipients.size}</h4>
                        <p className="text-[11px] text-slate-500">
                          {selectedRecipients.size} selected out of {recipientCandidates.length} eligible subscribed contact(s).
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSelectedRecipients((current) => setRecipientSelection(current, recipientCandidates, true))}
                          className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          Select all eligible
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedRecipients((current) => setRecipientSelection(current, filteredRecipientCandidates, true))}
                          className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          Select filtered
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedRecipients((current) => setRecipientSelection(current, filteredRecipientCandidates, false))}
                          className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          Deselect filtered
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedRecipients(new Map())}
                          className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          Clear all
                        </button>
                      </div>
                    </div>

                    <label className="relative block">
                      <Search className="absolute left-2.5 top-2.5 w-3.5 h-3.5 text-slate-400" />
                      <input
                        value={recipientSearch}
                        onChange={(event) => {
                          setRecipientSearch(event.target.value);
                          setRecipientPage(0);
                        }}
                        placeholder="Search recipients by name, email, or company"
                        className="w-full rounded-xl border border-slate-200 py-2 pl-8 pr-3"
                      />
                    </label>

                    <div className="max-h-52 overflow-y-auto divide-y divide-slate-100 rounded-xl border border-slate-100">
                      {recipientsLoading ? (
                        <p className="p-5 text-center text-slate-400">Loading eligible recipients...</p>
                      ) : pagedRecipientCandidates.length === 0 ? (
                        <p className="p-5 text-center text-slate-400">No eligible contacts match this list or search.</p>
                      ) : pagedRecipientCandidates.map((contact) => {
                        const email = String(contact.email).trim().toLowerCase();
                        return (
                          <label key={email} className="flex cursor-pointer items-center gap-2.5 px-3 py-2 hover:bg-slate-50">
                            <input
                              type="checkbox"
                              checked={selectedRecipients.has(email)}
                              onChange={(event) => setSelectedRecipients((current) => setRecipientSelection(current, [contact], event.target.checked))}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-semibold text-slate-800">{contact.name || email}</span>
                              <span className="block truncate text-[10px] text-slate-500">{email}{contact.company ? ` · ${contact.company}` : ''}</span>
                            </span>
                          </label>
                        );
                      })}
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-slate-500">
                        {filteredRecipientCandidates.length} eligible contact(s) shown
                      </span>
                      <div className="flex items-center gap-2">
                        <button type="button" disabled={recipientPage === 0} onClick={() => setRecipientPage((page) => Math.max(0, page - 1))} className="rounded border border-slate-200 p-1 disabled:opacity-40" aria-label="Previous recipient page">
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                        <span className="text-[10px] text-slate-500">Page {recipientPage + 1} of {recipientPageCount}</span>
                        <button type="button" disabled={recipientPage + 1 >= recipientPageCount} onClick={() => setRecipientPage((page) => Math.min(recipientPageCount - 1, page + 1))} className="rounded border border-slate-200 p-1 disabled:opacity-40" aria-label="Next recipient page">
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {/* STEP 4: Compose Email or Select a Template */}
              {wizardStep === 4 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 4: Write your email or start from a template</h4>
                    <p className="text-slate-500">You can personalize messages automatically using {'{{name}}'} or {'{{company}}'}.</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Start from a Saved Template (Optional)</label>
                      <select
                        value={campForm.template_id}
                        onChange={e => handleApplyTemplateToCampaign(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        <option value="">-- Write Custom Email --</option>
                        {templates.map(t => (
                          <option key={t.id} value={t.id}>{t.name} ({t.category})</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Email Subject Line *</label>
                      <input
                        required
                        value={campForm.subject}
                        onChange={e => setCampForm(f => ({ ...f, subject: e.target.value }))}
                        placeholder="e.g. Big news for {{name}}!"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 font-semibold"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Preview Text / Preheader (Optional)</label>
                    <input
                      value={campForm.preheader}
                      onChange={e => setCampForm(f => ({ ...f, preheader: e.target.value }))}
                      placeholder="Short summary shown next to the subject line in your recipient's inbox"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="font-semibold text-slate-700">Email Message Content *</label>
                      <span className="text-[11px] text-slate-400">Tip: Supports HTML or plain paragraphs</span>
                    </div>
                    <textarea
                      required
                      rows={9}
                      value={campForm.body_html}
                      onChange={e => setCampForm(f => ({ ...f, body_html: e.target.value }))}
                      className="w-full px-3 py-2.5 rounded-xl border border-slate-200 font-mono text-[11px]"
                    />
                  </div>
                </div>
              )}

              {/* STEP 5: Preview Email */}
              {wizardStep === 5 && (
                <div className="space-y-4 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">Step 5: Preview how your email looks</h4>
                      <p className="text-slate-500">Check formatting on desktop and mobile before sending a test.</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setWizardPreviewDevice('desktop')}
                        className={`px-3 py-1.5 rounded-lg flex items-center gap-1 font-semibold ${
                          wizardPreviewDevice === 'desktop' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        <Monitor className="w-3.5 h-3.5" /> Desktop
                      </button>
                      <button
                        type="button"
                        onClick={() => setWizardPreviewDevice('mobile')}
                        className={`px-3 py-1.5 rounded-lg flex items-center gap-1 font-semibold ${
                          wizardPreviewDevice === 'mobile' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        <Smartphone className="w-3.5 h-3.5" /> Mobile
                      </button>
                    </div>
                  </div>

                  <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                    <div className="bg-white rounded-xl border border-slate-200 p-3 space-y-1">
                      <div className="text-[11px] text-slate-500">
                        From: <strong>{selectedAccountObj ? `${getAccountDisplayName(selectedAccountObj)} <${selectedAccountObj.email_address}>` : 'Default Account'}</strong>
                      </div>
                      <div className="text-xs font-bold text-slate-900">
                        Subject: {campForm.subject || '(No Subject)'}
                      </div>
                      {campForm.preheader && (
                        <div className="text-[11px] text-slate-400">{campForm.preheader}</div>
                      )}
                    </div>
                    <div className="flex justify-center overflow-x-auto">
                      <div
                        className="bg-white border border-slate-200 rounded-xl p-4 max-h-72 overflow-y-auto"
                        style={{ width: wizardPreviewDevice === 'mobile' ? '360px' : '100%' }}
                        dangerouslySetInnerHTML={{ __html: campForm.body_html }}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-4 pt-1">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={campForm.exclude_unsubscribed} onChange={e => setCampForm(f => ({ ...f, exclude_unsubscribed: e.target.checked }))} />
                      <span>Automatically skip unsubscribed contacts</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={campForm.track_opens} onChange={e => setCampForm(f => ({ ...f, track_opens: e.target.checked }))} />
                      <span>Track email opens</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={campForm.track_clicks} onChange={e => setCampForm(f => ({ ...f, track_clicks: e.target.checked }))} />
                      <span>Track link clicks</span>
                    </label>
                  </div>
                </div>
              )}

              {/* STEP 6: Send a Test Email */}
              {wizardStep === 6 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 6: Send a test email to yourself</h4>
                    <p className="text-slate-500">
                      Test emails only go to the address you type below — your {selectedRecipients.size} campaign recipient(s) will NOT be emailed yet.
                    </p>
                  </div>

                  <div className="p-4 rounded-2xl border border-indigo-200 bg-indigo-50/50 space-y-3">
                    <label className="font-semibold text-slate-800 block">Send Test Email To</label>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="email"
                        value={wizardTestEmail}
                        onChange={e => setWizardTestEmail(e.target.value)}
                        placeholder={selectedAccountObj?.email_address || 'your-email@example.com'}
                        className="flex-1 px-3 py-2 rounded-xl border border-indigo-200 bg-white"
                      />
                      <button
                        type="button"
                        onClick={handleWizardSendTest}
                        disabled={sendingWizardTest}
                        className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                      >
                        {sendingWizardTest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}
                        {sendingWizardTest ? 'Sending Test...' : 'Send Test Email'}
                      </button>
                    </div>
                    {wizardTestSentTo && (
                      <div className="flex items-center gap-2 text-emerald-700 font-semibold">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Test email delivered to {wizardTestSentTo}! Check your inbox.</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* STEP 7: Confirm & Send or Schedule */}
              {wizardStep === 7 && (
                <div className="space-y-4 py-2">
                  <div>
                    <h4 className="text-sm font-bold text-slate-900">Step 7: Review and send or schedule</h4>
                    <p className="text-slate-500">Double-check your recipient count and details below. You will confirm one more time before sending.</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
                    <div>
                      <span className="text-[11px] text-slate-400 block">Campaign</span>
                      <span className="font-bold text-slate-900">{campForm.name || '(Untitled)'}</span>
                    </div>
                    <div>
                      <span className="text-[11px] text-slate-400 block">Sending From</span>
                      <span className="font-bold text-slate-900">{selectedAccountObj ? selectedAccountObj.email_address : 'Default Account'}</span>
                    </div>
                    <div>
                      <span className="text-[11px] text-slate-400 block">Subject</span>
                      <span className="font-bold text-slate-900">{campForm.subject || '(No Subject)'}</span>
                    </div>
                    <div>
                      <span className="text-[11px] text-slate-400 block">Recipients</span>
                      <span className={`font-bold ${selectedRecipients.size > 0 ? 'text-indigo-700' : 'text-rose-600'}`}>
                        {selectedRecipients.size} recipient{selectedRecipients.size === 1 ? '' : 's'}
                      </span>
                    </div>
                  </div>

                  {selectedRecipients.size === 0 && (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-center justify-between gap-2">
                      <span>No recipients selected yet. Select at least 1 contact in Step 3 before sending.</span>
                      <button type="button" onClick={() => setWizardStep(3)} className="px-3 py-1 rounded-lg bg-white border border-rose-200 font-semibold">
                        Go to Step 3
                      </button>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => setDispatchActionChoice('send_now')}
                      className={`p-3.5 rounded-xl border text-left transition ${
                        dispatchActionChoice === 'send_now' ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="font-bold text-slate-900 flex items-center gap-1.5">
                        <Send className="w-3.5 h-3.5 text-indigo-600" /> Send Immediately
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">Queue your campaign to send right after you confirm.</p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setDispatchActionChoice('schedule')}
                      className={`p-3.5 rounded-xl border text-left transition ${
                        dispatchActionChoice === 'schedule' ? 'border-indigo-600 bg-indigo-50/70' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="font-bold text-slate-900 flex items-center gap-1.5">
                        <CalendarClock className="w-3.5 h-3.5 text-sky-600" /> Schedule for Later
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">Pick a date and time for automatic delivery.</p>
                    </button>
                  </div>

                  {dispatchActionChoice === 'schedule' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Send Date &amp; Time *</label>
                        <input
                          type="datetime-local"
                          value={campForm.scheduled_at}
                          onChange={e => setCampForm(f => ({ ...f, scheduled_at: e.target.value }))}
                          className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                        />
                      </div>
                      <div>
                        <label className="font-semibold text-slate-700 block mb-1">Repeat Schedule</label>
                        <select
                          value={campForm.repeat_interval}
                          onChange={e => setCampForm(f => ({ ...f, repeat_interval: e.target.value }))}
                          className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                        >
                          <option value="none">One-time send</option>
                          <option value="weekly">Weekly</option>
                          <option value="monthly">Monthly</option>
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Step Footer Navigation */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  disabled={wizardStep === 1}
                  onClick={() => setWizardStep(s => Math.max(1, s - 1))}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700 disabled:opacity-40"
                >
                  ← Previous Step
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={savingCampaign}
                    onClick={handleSaveDraftAndClose}
                    className="px-3.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700"
                  >
                    Save Draft &amp; Exit
                  </button>

                  {wizardStep < 7 ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (!canAdvanceFromStep(wizardStep)) {
                          onNotify('err', wizardStep === 1 ? 'Enter a campaign name first.' : 'Enter a subject and email content first.');
                          return;
                        }
                        setWizardStep(s => Math.min(7, s + 1));
                      }}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold"
                    >
                      Next Step →
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={savingCampaign || selectedRecipients.size === 0}
                      onClick={handleWizardPrepareDispatch}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {savingCampaign ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      {dispatchActionChoice === 'schedule' ? 'Review & Schedule Campaign' : 'Review & Send Campaign'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Campaigns List */}
          <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100 text-xs">
              <div>
                <span className="font-bold text-slate-900">Your Email Campaigns</span>
                <p className="text-[11px] text-slate-500">Send test emails safely or manage active, scheduled, and completed campaigns.</p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="email"
                  value={testEmailTarget}
                  onChange={e => setTestEmailTarget(e.target.value)}
                  placeholder="Test email address..."
                  className="px-3 py-1.5 rounded-xl border border-slate-200 w-56"
                />
                <InfoHint text="Enter your email address here to use the quick Test button on any campaign row." />
              </div>
            </div>

            {loading ? (
              <div className="text-xs text-slate-400 py-8 text-center">Loading campaigns...</div>
            ) : campaigns.length === 0 ? (
              <div className="py-12 text-center space-y-2.5">
                <Send className="w-8 h-8 text-slate-300 mx-auto" />
                <div className="text-xs font-semibold text-slate-700">No campaigns created yet</div>
                <p className="text-[11px] text-slate-500">Click "Create Campaign" to start a guided 7-step email campaign.</p>
                <button
                  type="button"
                  onClick={openNewCampaignWizard}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" /> Create Your First Campaign
                </button>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {campaigns.map(c => {
                  const statusInfo = getCampaignStatusBadge(c);
                  const accountDisplay = cleanTextValue(c.account_label) || c.account_email || 'Default Account';
                  return (
                    <div key={c.id} className="py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs">
                      <div className="space-y-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900">{c.name}</span>
                          <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-bold uppercase">{c.campaign_type}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${statusInfo.cls}`}>
                            {statusInfo.label}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Subject: <span className="font-medium text-slate-700">{c.subject}</span> · From: {accountDisplay}
                          {c.scheduled_at && c.status === 'scheduled' && (
                            <> · Scheduled: {new Date(c.scheduled_at).toLocaleString()}</>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 flex flex-wrap gap-3">
                          <span>Recipients: <strong>{c.total_recipients}</strong></span>
                          <span>Sent: <strong className="text-emerald-700">{c.sent_count}</strong></span>
                          <span>Failed: <strong className="text-rose-700">{c.failed_count}</strong></span>
                          <span>Bounced: <strong>{c.bounce_count}</strong></span>
                          <span>Opens: <strong>{c.open_count}</strong></span>
                          <span>Clicks: <strong>{c.click_count}</strong></span>
                          <span>Replies: <strong>{c.reply_count}</strong></span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={async () => {
                            if (!testEmailTarget.trim()) {
                              onNotify('err', 'Enter a test email address in the box above first.');
                              return;
                            }
                            setSendingTestId(c.id);
                            try {
                              await api.sendTestEmailCampaign(c.id, testEmailTarget.trim());
                              onTestEmailSent?.();
                              onNotify('ok', `Test email sent to ${testEmailTarget.trim()}`);
                            } catch (err: any) {
                              onNotify('err', err.message);
                            } finally {
                              setSendingTestId(null);
                            }
                          }}
                          disabled={sendingTestId === c.id}
                          className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                        >
                          {sendingTestId === c.id ? 'Sending...' : 'Send Test'}
                        </button>

                        {!['completed', 'running', 'queued', 'scheduled'].includes(c.status) && (
                          <button
                            type="button"
                            onClick={() => openDispatchPreview(c)}
                            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1"
                          >
                            <Play className="w-3 h-3" /> Send Campaign
                          </button>
                        )}

                        {c.status === 'running' && (
                          <button
                            type="button"
                            onClick={async () => {
                              await api.pauseEmailCampaign(c.id);
                              await loadData();
                            }}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-white font-semibold flex items-center gap-1"
                          >
                            <Pause className="w-3 h-3" /> Pause
                          </button>
                        )}

                        {c.status === 'paused' && (
                          <button
                            type="button"
                            onClick={async () => {
                              await api.resumeEmailCampaign(c.id);
                              await loadData();
                            }}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold flex items-center gap-1"
                          >
                            <Play className="w-3 h-3" /> Resume
                          </button>
                        )}

                        {c.failed_count > 0 && (
                          <button
                            type="button"
                            onClick={async () => {
                              await api.retryFailedCampaign(c.id);
                              onNotify('ok', 'Retried failed recipients!');
                              await loadData();
                            }}
                            className="px-2.5 py-1.5 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 font-semibold flex items-center gap-1"
                          >
                            <RotateCcw className="w-3 h-3" /> Retry Failed
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={async () => {
                            setRecipientsModalCamp(c);
                            const rows = await api.getCampaignRecipients(c.id);
                            setRecipientsList(rows);
                          }}
                          className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50"
                          title="View Recipients Progress"
                        >
                          <Users className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={async () => {
                            await api.duplicateEmailCampaign(c.id);
                            onNotify('ok', 'Campaign duplicated as draft!');
                            await loadData();
                          }}
                          className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50"
                          title="Duplicate"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={async () => {
                            setEditingCampId(c.id);
                            setWizardStep(1);
                            setWizardTestSentTo(null);
                            setCampForm({
                              name: c.name,
                              campaign_type: c.campaign_type,
                              account_id: c.account_id || '',
                              template_id: c.template_id ? String(c.template_id) : '',
                              subject: c.subject,
                              preheader: c.preheader || '',
                              body_html: c.body_html,
                              list_id: c.list_id ? String(c.list_id) : '',
                              segment_id: c.segment_id ? String(c.segment_id) : '',
                              exclude_unsubscribed: Boolean(c.exclude_unsubscribed),
                              track_opens: Boolean(c.track_opens),
                              track_clicks: Boolean(c.track_clicks),
                              scheduled_at: c.scheduled_at ? c.scheduled_at.slice(0, 16) : '',
                              repeat_interval: c.repeat_interval || 'none'
                            });
                            setRecipientSearch('');
                            setRecipientPage(0);
                            try {
                              const rows = await loadAllCampaignRecipients(c.id);
                              const pendingSelection = new Map<string, RecipientContact>();
                              for (const recipient of rows) {
                                if (recipient.status !== 'pending' || !recipient.email) continue;
                                const email = String(recipient.email).trim().toLowerCase();
                                pendingSelection.set(email, { email, name: recipient.name || email });
                              }
                              setSelectedRecipients(pendingSelection);
                            } catch (err: any) {
                              onNotify('err', err.message || 'Failed to load saved campaign recipients.');
                            }
                            setShowCampForm(true);
                          }}
                          className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-50"
                          title="Edit Campaign"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => setDeleteCampaignTarget(c)}
                          className="p-1.5 rounded-lg border border-slate-200 hover:text-rose-600"
                          title="Delete Campaign"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-MODE 2: EMAIL TEMPLATE BUILDER */}
      {subMode === 'templates' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form onSubmit={handleSaveTemplate} className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Reusable Email Template Builder</h3>
                <p className="text-[11px] text-slate-500">Design clean email layouts compatible with Gmail, Outlook &amp; Apple Mail.</p>
              </div>
              <button
                type="submit"
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5"
              >
                <Save className="w-3.5 h-3.5" /> Save Template
              </button>
            </div>

            <div className="p-3 bg-indigo-50/70 border border-indigo-200 rounded-xl flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={aiTplPrompt}
                onChange={e => setAiTplPrompt(e.target.value)}
                placeholder="Describe the email template you want AI to create..."
                className="flex-1 px-3 py-2 rounded-xl border border-indigo-200 bg-white outline-none"
              />
              <button
                type="button"
                disabled={generatingTpl}
                onClick={handleAiGenerateTemplate}
                className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center gap-1.5 disabled:opacity-50"
              >
                {generatingTpl ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                Generate with AI
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                required
                value={tplForm.name}
                onChange={e => setTplForm(f => ({ ...f, name: e.target.value }))}
                placeholder="Template Name..."
                className="px-3 py-2 rounded-xl border border-slate-200"
              />
              <select
                value={tplForm.category}
                onChange={e => setTplForm(f => ({ ...f, category: e.target.value }))}
                className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="newsletter">Newsletter</option>
                <option value="announcement">Announcement</option>
                <option value="promotional">Promotional</option>
                <option value="product_update">Product Update</option>
                <option value="onboarding">Onboarding</option>
                <option value="outreach">Outreach</option>
                <option value="general">General</option>
              </select>
              <div className="flex items-center gap-2">
                <label className="text-[11px] font-semibold text-slate-600">Brand Color</label>
                <input
                  type="color"
                  value={brandCfg.primaryColor}
                  onChange={e => syncBlocksToHtml(blocks, { ...brandCfg, primaryColor: e.target.value })}
                  className="h-8 w-12 rounded cursor-pointer border border-slate-200"
                />
              </div>
            </div>

            <input
              value={tplForm.subject}
              onChange={e => setTplForm(f => ({ ...f, subject: e.target.value }))}
              placeholder="Default Subject Line"
              className="w-full px-3 py-2 rounded-xl border border-slate-200 font-semibold"
            />

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-slate-700">Email Sections</span>
                <div className="flex flex-wrap gap-1">
                  {(['header', 'text', 'button', 'image', 'columns', 'divider', 'footer'] as const).map(kind => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => syncBlocksToHtml([...blocks, { id: `b_${Date.now()}`, kind, heading: 'Section Title', text: 'Content here...', ctaText: 'Learn More', ctaUrl: 'https://example.com' }])}
                      className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-indigo-100 text-slate-700 font-semibold capitalize text-[11px]"
                    >
                      + {kind}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {blocks.map((b, idx) => (
                  <div key={b.id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="uppercase text-[10px] font-bold text-indigo-700">{b.kind} Block</span>
                      <div className="flex items-center gap-1">
                        {idx > 0 && (
                          <button type="button" onClick={() => {
                            const copy = [...blocks];
                            [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
                            syncBlocksToHtml(copy);
                          }} className="px-1.5 py-0.5 bg-white border border-slate-200 rounded text-[10px]">↑</button>
                        )}
                        <button type="button" onClick={() => syncBlocksToHtml(blocks.filter(x => x.id !== b.id))} className="text-slate-400 hover:text-rose-600">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    {b.kind === 'header' && (
                      <input value={b.heading || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, heading: e.target.value } : x))} placeholder="Header title" className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                    )}
                    {(b.kind === 'text' || b.kind === 'footer') && (
                      <textarea rows={2} value={b.text || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, text: e.target.value } : x))} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                    )}
                    {b.kind === 'button' && (
                      <div className="grid grid-cols-2 gap-2">
                        <input value={b.ctaText || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, ctaText: e.target.value } : x))} placeholder="Button Label" className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                        <input value={b.ctaUrl || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, ctaUrl: e.target.value } : x))} placeholder="https://..." className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                      </div>
                    )}
                    {b.kind === 'image' && (
                      <input value={b.imageUrl || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, imageUrl: e.target.value } : x))} placeholder="Public HTTPS Image URL" className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                    )}
                    {b.kind === 'columns' && (
                      <div className="grid grid-cols-2 gap-2">
                        <input value={b.leftText || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, leftText: e.target.value } : x))} placeholder="Left Column HTML/Text" className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                        <input value={b.rightText || ''} onChange={e => syncBlocksToHtml(blocks.map(x => x.id === b.id ? { ...x, rightText: e.target.value } : x))} placeholder="Right Column HTML/Text" className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white" />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <details className="pt-1">
              <summary className="cursor-pointer font-semibold text-slate-600">Advanced: Edit HTML Source</summary>
              <textarea
                rows={4}
                value={tplForm.body_html}
                onChange={e => setTplForm(f => ({ ...f, body_html: e.target.value }))}
                className="mt-2 w-full px-3 py-2 rounded-xl border border-slate-200 font-mono text-[11px] bg-slate-50"
              />
            </details>
          </form>

          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-800 flex items-center gap-1.5"><Eye className="w-3.5 h-3.5 text-indigo-600" /> Preview</span>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => setPreviewDevice('desktop')} className={`px-2.5 py-1 rounded-lg flex items-center gap-1 text-[11px] font-semibold ${previewDevice === 'desktop' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'}`}>
                    <Monitor className="w-3 h-3" /> Desktop
                  </button>
                  <button type="button" onClick={() => setPreviewDevice('mobile')} className={`px-2.5 py-1 rounded-lg flex items-center gap-1 text-[11px] font-semibold ${previewDevice === 'mobile' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'}`}>
                    <Smartphone className="w-3 h-3" /> Mobile
                  </button>
                </div>
              </div>
              <div className="bg-slate-100 rounded-xl p-3 flex justify-center overflow-x-auto max-h-80 overflow-y-auto">
                <div style={{ width: previewDevice === 'mobile' ? '360px' : '100%' }} dangerouslySetInnerHTML={{ __html: tplForm.body_html }} />
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-800">Saved Templates</span>
                <select value={tplCategoryFilter} onChange={e => setTplCategoryFilter(e.target.value)} className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-[11px]">
                  <option value="all">All Categories</option>
                  <option value="newsletter">Newsletter</option>
                  <option value="onboarding">Onboarding</option>
                  <option value="outreach">Outreach</option>
                  <option value="promotional">Promotional</option>
                </select>
              </div>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {filteredTemplates.map(t => (
                  <div key={t.id} className="p-2.5 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-slate-900 truncate">{t.name}</div>
                      <div className="text-[10px] text-slate-500 uppercase font-semibold">{t.category}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setTplForm({ id: t.id, name: t.name, category: t.category, subject: t.subject || '', preheader: t.preheader || '', body_html: t.body_html })}
                        className="px-2 py-1 rounded-lg bg-white border border-slate-200 hover:bg-indigo-50 text-indigo-700 font-semibold text-[11px]"
                      >
                        Load
                      </button>
                      {!t.is_system && (
                        <button type="button" onClick={async () => { await api.deleteEmailTemplate(t.id); await loadData(); }} className="p-1 text-slate-400 hover:text-rose-600">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Recipients Delivery Modal */}
      {recipientsModalCamp && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-2xl p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-slate-900">Recipients Status — {recipientsModalCamp.name}</span>
              <button type="button" onClick={() => setRecipientsModalCamp(null)} className="text-slate-400 hover:text-slate-700">✕</button>
            </div>
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
              {recipientsList.length === 0 ? (
                <p className="text-slate-400 py-6 text-center">No recipients prepared yet.</p>
              ) : (
                recipientsList.map(r => (
                  <div key={r.id} className="py-2 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-slate-800">{r.email}</div>
                      {r.error_message && <div className="text-[10px] text-rose-600">{r.error_message}</div>}
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      r.status === 'sent' ? 'bg-emerald-100 text-emerald-800'
                        : r.status === 'failed' || r.status === 'bounced' ? 'bg-rose-100 text-rose-800'
                        : 'bg-slate-100 text-slate-700'
                    }`}>{r.status}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal before Multi-Recipient Campaign Send/Schedule */}
      {dispatchPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-2xl space-y-3 rounded-2xl border border-slate-200 bg-white p-5 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <div>
                <h3 className="font-bold text-sm text-slate-900">
                  {dispatchPreview.action === 'schedule' ? 'Confirm Scheduled Campaign' : 'Confirm Campaign Send'}
                </h3>
                <p className="text-slate-500 mt-0.5">
                  <strong>{dispatchPreview.campaign.name}</strong> will be {dispatchPreview.action === 'schedule' ? `scheduled for ${new Date(dispatchPreview.scheduledAt!).toLocaleString()}` : 'sent'} to <strong>{dispatchPreview.recipients.length} recipient(s)</strong>.
                </p>
              </div>
              <button type="button" onClick={() => setDispatchPreview(null)} className="text-slate-400 hover:text-slate-700" aria-label="Close recipient confirmation">✕</button>
            </div>
            <ul className="max-h-64 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-100">
              {dispatchPreview.recipients.map((recipient, idx) => (
                <li key={`${recipient.id || idx}-${recipient.email}`} className="px-3 py-2 text-slate-700">
                  {recipient.email}
                </li>
              ))}
            </ul>
            <p className="text-[11px] text-slate-500">
              Unsubscribed and invalid email addresses are automatically skipped before sending.
            </p>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button type="button" disabled={confirmingDispatch} onClick={() => setDispatchPreview(null)} className="rounded-xl border border-slate-200 px-3.5 py-2 font-semibold">
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmingDispatch}
                onClick={confirmCampaignDispatch}
                className="rounded-xl bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700 flex items-center gap-1.5 disabled:opacity-50"
              >
                {confirmingDispatch && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {dispatchPreview.action === 'schedule' ? 'Confirm & Schedule' : 'Confirm & Send Campaign'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Campaign Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteCampaignTarget)}
        title={`Delete campaign "${deleteCampaignTarget?.name}"?`}
        description="This deletes the campaign and its recipient log. Sent emails already in recipient inboxes are not affected."
        confirmLabel="Delete Campaign"
        tone="danger"
        onCancel={() => setDeleteCampaignTarget(null)}
        onConfirm={async () => {
          if (!deleteCampaignTarget) return;
          await api.deleteEmailCampaign(deleteCampaignTarget.id);
          setDeleteCampaignTarget(null);
          onNotify('ok', 'Campaign deleted.');
          await loadData();
        }}
      />
    </div>
  );
};
