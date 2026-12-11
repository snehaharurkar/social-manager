import React, { useEffect, useRef, useState } from 'react';
import {
  Calendar,
  Clock,
  Filter,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Upload,
  Users,
  XCircle
} from 'lucide-react';
import { api } from '../../api';
import type { WhatsAppAccount, WhatsAppContact } from '../../types';
import { MultiFileUploader } from '../MultiFileUploader';

interface SharedTabProps {
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}

// ============================================================================
// 1. CONTACTS, LISTS, CSV/EXCEL IMPORT & AUDIENCE SEGMENTS
// ============================================================================
export const WhatsAppContactsTab: React.FC<SharedTabProps> = ({
  accounts,
  selectedAccountId,
  onNotify
}) => {
  const [contacts, setContacts] = useState<WhatsAppContact[]>([]);
  const [lists, setLists] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [qualityFilter, setQualityFilter] = useState('all');

  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState({
    account_id: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    name: '',
    phone_number: '',
    email: '',
    location: '',
    status: 'new',
    lead_quality: 'warm',
    tags: '',
    notes: '',
    opt_in_status: 'opted_in'
  });

  const [newListName, setNewListName] = useState('');
  const [selectedListId, setSelectedListId] = useState('');
  const [segmentName, setSegmentName] = useState('');
  const [segmentRule, setSegmentRule] = useState({ status: 'all', leadQuality: 'all', tag: '', location: '' });
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [importFiles, setImportFiles] = useState<File[]>([]);
  const [importingSheets, setImportingSheets] = useState(false);
  const [importProgress, setImportProgress] = useState(0);

  const loadAll = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (selectedAccountId && selectedAccountId !== 'all') qs.set('accountId', selectedAccountId);
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (qualityFilter !== 'all') qs.set('leadQuality', qualityFilter);
      if (search) qs.set('search', search);
      const [cData, lData, sData] = await Promise.all([
        fetch(`/api/whatsapp/contacts?${qs.toString()}`).then((r) => r.json()).then((d) => d.contacts || []),
        api.getWhatsAppLists(selectedAccountId),
        api.getWhatsAppSegments(selectedAccountId)
      ]);
      setContacts(cData);
      setLists(lData);
      setSegments(sData);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [selectedAccountId, statusFilter, qualityFilter, search]);

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.saveWhatsAppContact({
        ...form,
        account_id: form.account_id || (selectedAccountId !== 'all' ? selectedAccountId : accounts[0]?.id || '')
      });
      setShowAdd(false);
      setForm({ account_id: accounts[0]?.id || '', name: '', phone_number: '', email: '', location: '', status: 'new', lead_quality: 'warm', tags: '', notes: '', opt_in_status: 'opted_in' });
      onNotify('ok', 'Contact saved and synced to SocialManager CRM.');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleImportMultipleSheets = async () => {
    if (importFiles.length === 0) return;
    setImportingSheets(true);
    setImportProgress(5);
    try {
      const acctId = selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || '');
      const res = importFiles.length === 1
        ? await api.importWhatsAppContactsFile(importFiles[0], acctId, selectedListId)
        : await api.importWhatsAppContactsFiles(importFiles, acctId, selectedListId, setImportProgress);
      onNotify(
        'ok',
        `Imported ${res.importedCount ?? res.imported ?? 0} contacts, updated ${res.updatedCount ?? res.updated ?? 0}, skipped ${(res.duplicatesSkipped ?? res.skipped ?? 0) + (res.invalidCount ?? 0)} across ${importFiles.length} file(s).`
      );
      setImportFiles([]);
      setShowImportPanel(false);
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message || 'Import failed');
    } finally {
      setImportingSheets(false);
    }
  };

  const handleCreateList = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newListName.trim()) return;
    try {
      await api.saveWhatsAppList({ account_id: selectedAccountId !== 'all' ? selectedAccountId : '', name: newListName.trim() });
      setNewListName('');
      onNotify('ok', 'Contact list created.');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleCreateSegment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!segmentName.trim()) return;
    try {
      await api.saveWhatsAppSegment({
        account_id: selectedAccountId !== 'all' ? selectedAccountId : '',
        name: segmentName.trim(),
        rules: segmentRule
      });
      setSegmentName('');
      onNotify('ok', 'Audience segment saved.');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, phone, email, tag..."
              className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-xl w-56"
            />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-xl">
            <option value="all">All Statuses</option>
            <option value="new">New</option>
            <option value="contacted">Contacted</option>
            <option value="engaged">Engaged</option>
            <option value="escalated">Escalated</option>
            <option value="converted">Converted</option>
            <option value="closed">Closed</option>
          </select>
          <select value={qualityFilter} onChange={(e) => setQualityFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-xl">
            <option value="all">All Lead Qualities</option>
            <option value="hot">Hot</option>
            <option value="warm">Warm</option>
            <option value="cold">Cold</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select value={selectedListId} onChange={(e) => setSelectedListId(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-xl">
            <option value="">Import into All Contacts</option>
            {lists.map((l) => <option key={l.id} value={l.id}>List: {l.name}</option>)}
          </select>
          <button
            type="button"
            onClick={() => setShowImportPanel((v) => !v)}
            className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
          >
            <Upload className="w-3.5 h-3.5" /> Import CSV / Excel (Multi)
          </button>
          <button
            type="button"
            onClick={() => setShowAdd(!showAdd)}
            className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" /> Add Contact
          </button>
        </div>
      </div>

      {showImportPanel && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800">Multi-File Contact Import (.csv, .xlsx, .xls)</span>
            <button type="button" onClick={() => setShowImportPanel(false)} className="text-xs text-slate-400 hover:text-slate-600">
              Close
            </button>
          </div>
          <MultiFileUploader
            compact
            ariaLabel="Import WhatsApp contact spreadsheets"
            multiple
            maxFiles={10}
            maxFileSizeBytes={20 * 1024 * 1024}
            accept=".csv,.xlsx,.xls"
            allowedExtensions={['.csv', '.xlsx', '.xls']}
            hint="Select up to 10 CSV or Excel sheets (20 MB max each)"
            externalBusy={importingSheets}
            externalProgress={importProgress}
            onFilesChange={setImportFiles}
          />
          {importFiles.length > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={importingSheets}
                onClick={handleImportMultipleSheets}
                className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {importingSheets ? 'Importing...' : `Import ${importFiles.length} Sheet${importFiles.length === 1 ? '' : 's'}`}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Add Contact Modal/Panel */}
      {showAdd && (
        <form onSubmit={handleSaveContact} className="bg-white border border-emerald-200 rounded-2xl p-5 grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <label className="text-[11px] font-semibold text-slate-600">WhatsApp Account</label>
            <select value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })} className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Phone Number *</label>
            <input required value={form.phone_number} onChange={(e) => setForm({ ...form, phone_number: e.target.value })} placeholder="919876543210" className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Full Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Aarav Sharma" className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Email</label>
            <input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="lead@example.com" className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Location</label>
            <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="Mumbai / New York" className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Tags (comma separated)</label>
            <input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="vip, demo" className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Lead Quality</label>
            <select value={form.lead_quality} onChange={(e) => setForm({ ...form, lead_quality: e.target.value })} className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="hot">Hot</option>
              <option value="warm">Warm</option>
              <option value="cold">Cold</option>
            </select>
          </div>
          <div className="flex items-end gap-2">
            <button type="submit" className="px-4 py-1.5 bg-emerald-600 text-white rounded-lg text-xs font-bold">Save Lead</button>
            <button type="button" onClick={() => setShowAdd(false)} className="px-3 py-1.5 border border-slate-200 rounded-lg text-xs">Cancel</button>
          </div>
        </form>
      )}

      {/* Contacts Table */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto">
        <table className="w-full text-xs text-left">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px]">
            <tr>
              <th className="px-4 py-3">Contact</th>
              <th className="px-4 py-3">Quality &amp; Status</th>
              <th className="px-4 py-3">Intent / Budget</th>
              <th className="px-4 py-3">Tags &amp; Location</th>
              <th className="px-4 py-3">Opt-In</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr><td colSpan={6} className="p-8 text-center text-slate-400">Loading contacts...</td></tr>
            ) : contacts.length === 0 ? (
              <tr><td colSpan={6} className="p-8 text-center text-slate-400">No contacts yet. Add contacts, import CSV/Excel, or wait for inbound messages.</td></tr>
            ) : (
              contacts.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3">
                    <p className="font-bold text-slate-900">{c.name || 'Unnamed'}</p>
                    <p className="font-mono text-[11px] text-slate-500">+{c.phone_number}</p>
                    {c.email && <p className="text-[10px] text-slate-400">{c.email}</p>}
                  </td>
                  <td className="px-4 py-3 space-y-1">
                    <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      c.lead_quality === 'hot' ? 'bg-rose-100 text-rose-700' : c.lead_quality === 'cold' ? 'bg-sky-100 text-sky-700' : 'bg-amber-100 text-amber-800'
                    }`}>{c.lead_quality || 'warm'} ({c.lead_score || 20})</span>
                    <p className="text-[11px] text-slate-600 capitalize">{c.status}</p>
                  </td>
                  <td className="px-4 py-3 text-[11px] text-slate-600">
                    {c.intent ? <p>Intent: <strong>{c.intent}</strong></p> : <span className="text-slate-400">-</span>}
                    {c.budget && <p>Budget: <strong>{c.budget}</strong></p>}
                  </td>
                  <td className="px-4 py-3">
                    <p className="text-[11px] text-slate-700">{c.tags || '-'}</p>
                    {c.location && <p className="text-[10px] text-slate-400">{c.location}</p>}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${c.opt_in_status === 'opted_out' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-700'}`}>
                      {c.opt_in_status || 'opted_in'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={async () => {
                        if (confirm('Delete this contact?')) {
                          await api.deleteWhatsAppContact(c.id);
                          loadAll();
                        }
                      }}
                      className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Lists & Dynamic Audience Segments */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <h4 className="text-xs font-bold text-slate-800 flex items-center gap-1.5"><Users className="w-4 h-4 text-emerald-600" /> Contact Lists</h4>
          <form onSubmit={handleCreateList} className="flex gap-2">
            <input value={newListName} onChange={(e) => setNewListName(e.target.value)} placeholder="New list name..." className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-lg" />
            <button type="submit" className="px-3 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-semibold">Create</button>
          </form>
          <div className="space-y-1.5">
            {lists.map((l) => (
              <div key={l.id} className="flex items-center justify-between px-3 py-2 bg-slate-50 rounded-xl text-xs">
                <span className="font-semibold text-slate-800">{l.name}</span>
                <span className="text-slate-500">{l.member_count || 0} contacts</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <h4 className="text-xs font-bold text-slate-800 flex items-center gap-1.5"><Filter className="w-4 h-4 text-indigo-600" /> Dynamic Audience Segments</h4>
          <form onSubmit={handleCreateSegment} className="grid grid-cols-2 gap-2">
            <input value={segmentName} onChange={(e) => setSegmentName(e.target.value)} placeholder="Segment name..." className="col-span-2 px-3 py-1.5 text-xs border border-slate-200 rounded-lg" />
            <select value={segmentRule.leadQuality} onChange={(e) => setSegmentRule({ ...segmentRule, leadQuality: e.target.value })} className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="all">Any Quality</option>
              <option value="hot">Hot Leads</option>
              <option value="warm">Warm Leads</option>
              <option value="cold">Cold Leads</option>
            </select>
            <input value={segmentRule.tag} onChange={(e) => setSegmentRule({ ...segmentRule, tag: e.target.value })} placeholder="Tag contains..." className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg" />
            <button type="submit" className="col-span-2 px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-semibold">Save Segment</button>
          </form>
          <div className="space-y-1.5">
            {segments.map((s) => (
              <div key={s.id} className="flex items-center justify-between px-3 py-2 bg-indigo-50/50 rounded-xl text-xs">
                <span className="font-semibold text-slate-800">{s.name}</span>
                <span className="font-bold text-indigo-700">{s.matchedCount ?? 0} matched</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 2. BROADCAST CAMPAIGNS MANAGER
// ============================================================================
export const WhatsAppCampaignsTab: React.FC<SharedTabProps> = ({
  accounts,
  selectedAccountId,
  onNotify
}) => {
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [lists, setLists] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [previewAudience, setPreviewAudience] = useState<{ count: number; contacts: any[] } | null>(null);

  const [form, setForm] = useState({
    account_id: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    name: '',
    message_type: 'text',
    body_text: 'Hi {{name}}, we have an update for you! Reply here if you would like more details.',
    media_url: '',
    template_name: '',
    template_language: 'en_US',
    listId: '',
    status: 'all',
    leadQuality: 'all',
    tag: '',
    location: '',
    require24hWindow: false,
    scheduled_at: '',
    send_now: true
  });

  const loadData = async () => {
    setLoading(true);
    try {
      const [c, t, l] = await Promise.all([
        api.getWhatsAppCampaigns(selectedAccountId),
        api.getWhatsAppTemplates(selectedAccountId),
        api.getWhatsAppLists(selectedAccountId)
      ]);
      setCampaigns(c);
      setTemplates(t);
      setLists(l);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedAccountId]);

  const checkAudience = async () => {
    try {
      const res = await api.previewWhatsAppAudience({
        accountId: form.account_id || selectedAccountId,
        filter: {
          listId: form.listId || undefined,
          status: form.status,
          leadQuality: form.leadQuality,
          tag: form.tag,
          location: form.location,
          require24hWindow: form.require24hWindow
        }
      });
      setPreviewAudience(res);
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    try {
      await api.saveWhatsAppCampaign({
        account_id: form.account_id || accounts[0]?.id,
        name: form.name,
        message_type: form.message_type,
        body_text: form.body_text,
        media_url: form.media_url || null,
        template_name: form.message_type === 'template' ? form.template_name : null,
        template_language: form.template_language,
        audience_filter: {
          listId: form.listId || undefined,
          status: form.status,
          leadQuality: form.leadQuality,
          tag: form.tag,
          location: form.location,
          require24hWindow: form.require24hWindow
        },
        scheduled_at: !form.send_now ? form.scheduled_at : null,
        send_now: form.send_now
      });
      setForm((prev) => ({ ...prev, name: '' }));
      onNotify('ok', form.send_now ? 'Broadcast campaign executed.' : 'Broadcast campaign scheduled.');
      await loadData();
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <form onSubmit={handleCreateCampaign} className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3.5">
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2"><Radio className="w-4 h-4 text-emerald-600" /> Create WhatsApp Broadcast</h3>

        <div>
          <label className="text-[11px] font-semibold text-slate-600">WhatsApp Business Account</label>
          <select value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name} ({a.status})</option>)}
          </select>
        </div>

        <div>
          <label className="text-[11px] font-semibold text-slate-600">Campaign Name *</label>
          <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="June Product Launch" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Message Type</label>
            <select value={form.message_type} onChange={(e) => setForm({ ...form, message_type: e.target.value })} className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 rounded-xl">
              <option value="text">Text Message</option>
              <option value="image">Image + Caption</option>
              <option value="video">Video + Caption</option>
              <option value="document">Document Attachment</option>
              <option value="template">Approved Meta Template</option>
            </select>
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Contact List</label>
            <select value={form.listId} onChange={(e) => setForm({ ...form, listId: e.target.value })} className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 rounded-xl">
              <option value="">All Opted-In Contacts</option>
              {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
        </div>

        {form.message_type === 'template' && (
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Select Template</label>
            <select value={form.template_name} onChange={(e) => {
              const t = templates.find((x) => x.name === e.target.value);
              setForm({ ...form, template_name: e.target.value, body_text: t?.body_text || form.body_text, template_language: t?.language || 'en_US' });
            }} className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 rounded-xl">
              <option value="">-- Choose template --</option>
              {templates.map((t) => <option key={t.id} value={t.name}>{t.name} ({t.status})</option>)}
            </select>
          </div>
        )}

        {(form.message_type === 'image' || form.message_type === 'video' || form.message_type === 'document') && (
          <div className="space-y-2">
            <label className="text-[11px] font-semibold text-slate-600">Media Attachment (1 media item per WhatsApp campaign)</label>
            <MultiFileUploader
              compact
              ariaLabel="Upload WhatsApp campaign media"
              multiple={false}
              maxFiles={1}
              maxFileSizeBytes={100 * 1024 * 1024}
              accept={form.message_type === 'image' ? 'image/*' : form.message_type === 'video' ? 'video/*' : '.pdf,.doc,.docx,.xlsx,.csv,.txt'}
              hint="WhatsApp template/broadcast campaigns attach 1 media header item"
              uploadHandler={(file, onProgress) =>
                typeof api.uploadMediaWithProgress === 'function'
                  ? api.uploadMediaWithProgress(file, onProgress)
                  : api.uploadMedia(file)
              }
              onUploaded={(uploaded) => {
                if (uploaded[0]?.url) {
                  setForm((prev) => ({ ...prev, media_url: uploaded[0].url }));
                }
              }}
            />
            <input value={form.media_url} onChange={(e) => setForm({ ...form, media_url: e.target.value })} placeholder="Or paste https://... or /uploads/file.jpg" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          </div>
        )}

        <div>
          <label className="text-[11px] font-semibold text-slate-600">Message Content (supports {'{{name}}'})</label>
          <textarea rows={4} value={form.body_text} onChange={(e) => setForm({ ...form, body_text: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        </div>

        <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/80 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-700">Audience Filters</span>
            <button type="button" onClick={checkAudience} className="text-[11px] text-emerald-700 font-bold underline">Preview Count</button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <select value={form.leadQuality} onChange={(e) => setForm({ ...form, leadQuality: e.target.value })} className="px-2 py-1.5 text-[11px] border border-slate-200 rounded-lg">
              <option value="all">All Quality</option>
              <option value="hot">Hot</option>
              <option value="warm">Warm</option>
              <option value="cold">Cold</option>
            </select>
            <input value={form.tag} onChange={(e) => setForm({ ...form, tag: e.target.value })} placeholder="Tag..." className="px-2 py-1.5 text-[11px] border border-slate-200 rounded-lg" />
            <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="City..." className="px-2 py-1.5 text-[11px] border border-slate-200 rounded-lg" />
          </div>
          {previewAudience && (
            <p className="text-[11px] text-emerald-700 font-semibold">{previewAudience.count} eligible opted-in recipients matched.</p>
          )}
        </div>

        <div className="flex items-center gap-4 text-xs">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="radio" checked={form.send_now} onChange={() => setForm({ ...form, send_now: true })} /> Send Immediately
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="radio" checked={!form.send_now} onChange={() => setForm({ ...form, send_now: false })} /> Schedule
          </label>
        </div>

        {!form.send_now && (
          <input type="datetime-local" required value={form.scheduled_at} onChange={(e) => setForm({ ...form, scheduled_at: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        )}

        <button type="submit" disabled={sending} className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-2 disabled:opacity-50">
          {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          {form.send_now ? 'Launch Broadcast Campaign' : 'Schedule Broadcast Campaign'}
        </button>
      </form>

      <div className="lg:col-span-7 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900">Campaign History &amp; Delivery Analytics</h3>
          <button type="button" onClick={loadData} className="px-3 py-1.5 border border-slate-200 rounded-xl text-xs font-semibold flex items-center gap-1">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
        {campaigns.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-400">
            No WhatsApp campaigns created yet.
          </div>
        ) : (
          campaigns.map((c) => (
            <div key={c.id} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">{c.name}</h4>
                  <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-2">{c.body_text}</p>
                </div>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  c.status === 'completed' ? 'bg-emerald-100 text-emerald-800' : c.status === 'failed' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                }`}>{c.status}</span>
              </div>

              <div className="grid grid-cols-5 gap-2 text-center text-xs bg-slate-50 rounded-xl p-2.5">
                <div><p className="text-[10px] text-slate-500">Total</p><p className="font-bold">{c.total_recipients}</p></div>
                <div><p className="text-[10px] text-slate-500">Sent</p><p className="font-bold text-emerald-700">{c.sent_count}</p></div>
                <div><p className="text-[10px] text-slate-500">Delivered</p><p className="font-bold text-sky-700">{c.delivered_count}</p></div>
                <div><p className="text-[10px] text-slate-500">Read</p><p className="font-bold text-indigo-700">{c.read_count}</p></div>
                <div><p className="text-[10px] text-slate-500">Failed</p><p className="font-bold text-rose-600">{c.failed_count}</p></div>
              </div>

              <div className="flex items-center justify-end gap-2">
                {c.status === 'draft' && (
                  <button type="button" onClick={() => api.sendWhatsAppCampaign(c.id).then(loadData).catch((e) => onNotify('err', e.message))} className="px-3 py-1 bg-emerald-600 text-white rounded-lg text-[11px] font-semibold">
                    Send Now
                  </button>
                )}
                {c.failed_count > 0 && (
                  <button type="button" onClick={() => api.retryWhatsAppCampaignFailed(c.id).then(loadData).catch((e) => onNotify('err', e.message))} className="px-3 py-1 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg text-[11px] font-semibold flex items-center gap-1">
                    <RotateCcw className="w-3 h-3" /> Retry Failed Only
                  </button>
                )}
                <button type="button" onClick={() => api.deleteWhatsAppCampaign(c.id).then(loadData)} className="px-2.5 py-1 text-rose-600 hover:bg-rose-50 rounded-lg text-[11px]">
                  Delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 3. SCHEDULED MESSAGES QUEUE (BACKEND CRON)
// ============================================================================
export const WhatsAppScheduledTab: React.FC<SharedTabProps> = ({
  accounts,
  selectedAccountId,
  onNotify
}) => {
  const [items, setItems] = useState<any[]>([]);
  const [form, setForm] = useState({
    account_id: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    title: '',
    recipientsText: '',
    content: '',
    scheduled_at: '',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    recurrence: 'none'
  });

  const load = async () => {
    try {
      const list = await api.getWhatsAppScheduled(selectedAccountId);
      setItems(list);
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  useEffect(() => {
    load();
  }, [selectedAccountId]);

  const handleSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const recipients = form.recipientsText.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
      await api.saveWhatsAppScheduled({
        account_id: form.account_id || accounts[0]?.id,
        title: form.title,
        recipients,
        content: form.content,
        scheduled_at: new Date(form.scheduled_at).toISOString(),
        timezone: form.timezone,
        recurrence: form.recurrence
      });
      setForm((p) => ({ ...p, title: '', recipientsText: '', content: '' }));
      onNotify('ok', 'Message scheduled cleanly on backend scheduler.');
      await load();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <form onSubmit={handleSchedule} className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3.5">
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2"><Calendar className="w-4 h-4 text-emerald-600" /> Schedule WhatsApp Message</h3>
        <div>
          <label className="text-[11px] font-semibold text-slate-600">WhatsApp Account</label>
          <select value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
          </select>
        </div>
        <div>
          <label className="text-[11px] font-semibold text-slate-600">Schedule Title</label>
          <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Appointment Reminder" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        </div>
        <div>
          <label className="text-[11px] font-semibold text-slate-600">Recipient Phone Numbers (comma or newline) *</label>
          <textarea required rows={2} value={form.recipientsText} onChange={(e) => setForm({ ...form, recipientsText: e.target.value })} placeholder="919876543210, 919811112222" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl font-mono" />
        </div>
        <div>
          <label className="text-[11px] font-semibold text-slate-600">Message Content *</label>
          <textarea required rows={3} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} placeholder="Hi {{name}}, friendly reminder about your scheduled session!" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Date &amp; Time *</label>
            <input required type="datetime-local" value={form.scheduled_at} onChange={(e) => setForm({ ...form, scheduled_at: e.target.value })} className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 rounded-xl" />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-600">Recurrence</label>
            <select value={form.recurrence} onChange={(e) => setForm({ ...form, recurrence: e.target.value })} className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 rounded-xl">
              <option value="none">One-time</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </div>
        </div>
        <button type="submit" className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold">
          Schedule Message
        </button>
      </form>

      <div className="lg:col-span-7 space-y-3">
        <h3 className="text-sm font-bold text-slate-900">Scheduled Queue &amp; Delivery History</h3>
        {items.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-400">No scheduled messages yet.</div>
        ) : (
          items.map((item) => (
            <div key={item.id} className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-col gap-2">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{item.title || 'Scheduled Message'}</h4>
                  <p className="text-[11px] text-slate-500 flex items-center gap-1.5 mt-0.5">
                    <Clock className="w-3 h-3" /> {new Date(item.scheduled_at).toLocaleString()} ({item.timezone}) · {item.recurrence}
                  </p>
                </div>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  item.status === 'sent' ? 'bg-emerald-100 text-emerald-700' : item.status === 'failed' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                }`}>{item.status}</span>
              </div>
              <p className="text-xs text-slate-700 bg-slate-50 p-2.5 rounded-xl">{item.content}</p>
              {item.error_message && <p className="text-[11px] text-rose-600">Error: {item.error_message}</p>}
              <div className="flex items-center justify-end gap-2">
                {item.status === 'pending' && (
                  <button type="button" onClick={() => api.cancelWhatsAppScheduled(item.id).then(load)} className="px-2.5 py-1 border border-slate-200 rounded-lg text-[11px] flex items-center gap-1">
                    <XCircle className="w-3 h-3" /> Cancel
                  </button>
                )}
                {item.status === 'failed' && (
                  <button type="button" onClick={() => api.retryWhatsAppScheduled(item.id).then(load).catch((e) => onNotify('err', e.message))} className="px-2.5 py-1 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg text-[11px] font-semibold flex items-center gap-1">
                    <RotateCcw className="w-3 h-3" /> Retry
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
