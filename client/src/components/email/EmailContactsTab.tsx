import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  Filter,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldOff,
  Trash2,
  Upload,
  UserPlus
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import {
  eligibleContactRecipients,
  normalizeRecipientEmail,
  pruneContactSelection,
  setContactSelection
} from './recipientSelection';
import { BulkEmailComposerModal } from './BulkEmailComposerModal';

interface EmailContactsTabProps {
  accounts: EmailAccount[];
  contacts: EmailContact[];
  lists: any[];
  segments: any[];
  onRefresh: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  onQuickEmail: (email: string, contactId: number) => void;
}

export const EmailContactsTab: React.FC<EmailContactsTabProps> = ({
  accounts,
  contacts,
  lists,
  segments,
  onRefresh,
  onNotify,
  onQuickEmail
}) => {
  const [search, setSearch] = useState('');
  const [listFilter, setListFilter] = useState('all');
  const [segmentFilter, setSegmentFilter] = useState('all');
  const [filteredContacts, setFilteredContacts] = useState<EmailContact[]>(contacts);
  const [suppressions, setSuppressions] = useState<any[]>([]);
  const [selectedContactIds, setSelectedContactIds] = useState<Set<number>>(new Set());
  const [bulkComposerOpen, setBulkComposerOpen] = useState(false);
  const [newListName, setNewListName] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showSegmentModal, setShowSegmentModal] = useState(false);

  // Add Contact Form
  const [contactForm, setContactForm] = useState({
    email: '',
    name: '',
    company: '',
    phone: '',
    job_title: '',
    lead_status: 'new',
    tags: '',
    listId: ''
  });

  // Spreadsheet Import Wizard State
  const [inspectData, setInspectData] = useState<any>(null);
  const [colMap, setColMap] = useState<Record<string, string>>({ email: '', name: '', company: '', phone: '', tags: '' });
  const [importListId, setImportListId] = useState('');
  const [importTags, setImportTags] = useState('');
  const [importing, setImporting] = useState(false);

  // Segment Builder Form
  const [segForm, setSegForm] = useState({
    name: '',
    lead_status: 'all',
    source: 'all',
    tag: '',
    engagement: 'all',
    min_score: ''
  });

  const loadFiltered = async () => {
    try {
      const params: Record<string, string> = {};
      if (search.trim()) params.search = search.trim();
      if (listFilter !== 'all') params.listId = listFilter;
      if (segmentFilter !== 'all') params.segmentId = segmentFilter;
      const [cRows, supRows] = await Promise.all([api.getEmailContacts(params), api.getEmailSuppressions()]);
      setFilteredContacts(cRows);
      setSuppressions(supRows);
    } catch {}
  };

  useEffect(() => {
    const timer = window.setTimeout(() => loadFiltered(), 200);
    return () => window.clearTimeout(timer);
  }, [contacts, listFilter, segmentFilter, search]);

  const suppressedEmails = useMemo(
    () => new Set(suppressions.map((item) => normalizeRecipientEmail(item.email || ''))),
    [suppressions]
  );
  const eligibleFilteredContacts = useMemo(
    () => eligibleContactRecipients(filteredContacts, suppressedEmails),
    [filteredContacts, suppressedEmails]
  );
  const eligibleFilteredIds = useMemo(
    () => new Set(eligibleFilteredContacts.map((contact) => contact.id)),
    [eligibleFilteredContacts]
  );
  const selectedRecipients = useMemo(
    () => eligibleContactRecipients(contacts.filter((contact) => selectedContactIds.has(contact.id)), suppressedEmails),
    [contacts, selectedContactIds, suppressedEmails]
  );
  const excludedFilteredCount = Math.max(0, filteredContacts.length - eligibleFilteredContacts.length);
  const allFilteredEligibleSelected = eligibleFilteredContacts.length > 0
    && eligibleFilteredContacts.every((contact) => selectedContactIds.has(contact.id));

  useEffect(() => {
    setSelectedContactIds((current) => pruneContactSelection(current, contacts, suppressedEmails));
  }, [contacts, suppressedEmails]);

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.saveEmailContact({
        ...contactForm,
        tags: contactForm.tags.split(',').map(x => x.trim()).filter(Boolean),
        listId: contactForm.listId ? Number(contactForm.listId) : undefined
      });
      setShowAddModal(false);
      setContactForm({ email: '', name: '', company: '', phone: '', job_title: '', lead_status: 'new', tags: '', listId: '' });
      onNotify('ok', 'Contact saved & deduplicated!');
      onRefresh();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleInspectSheet = async (file: File) => {
    setImporting(true);
    try {
      const res = await api.inspectEmailContactsSheet(file);
      setInspectData(res);
      const lowerHeaders = (res.headers || []).map((h: string) => String(h).toLowerCase());
      const findH = (keys: string[]) => res.headers[lowerHeaders.findIndex((h: string) => keys.some(k => h.includes(k)))] || '';
      setColMap({
        email: findH(['email', 'e-mail', 'mail']),
        name: findH(['name', 'full']),
        company: findH(['company', 'org', 'business']),
        phone: findH(['phone', 'mobile']),
        tags: findH(['tag', 'segment'])
      });
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!inspectData?.filePath || !colMap.email) {
      onNotify('err', 'Select an Email column before importing.');
      return;
    }
    setImporting(true);
    try {
      const res = await api.importEmailContactsSheet({
        filePath: inspectData.filePath,
        mapping: colMap,
        listId: importListId ? Number(importListId) : undefined,
        tags: importTags
      });
      onNotify('ok', `Imported contacts: ${res.created} new, ${res.updated} deduplicated/updated, ${res.skippedInvalid} invalid skipped.`);
      setShowImportModal(false);
      setInspectData(null);
      onRefresh();
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {/* Top Action Bar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search email, name, company, tag..."
              aria-label="Search contacts"
              className="pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 outline-none w-56"
            />
          </div>
          <select value={listFilter} onChange={e => setListFilter(e.target.value)} className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white">
            <option value="all">All Lists</option>
            {lists.map(l => <option key={l.id} value={l.id}>{l.name} ({l.member_count || 0})</option>)}
          </select>
          <select value={segmentFilter} onChange={e => setSegmentFilter(e.target.value)} className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white">
            <option value="all">All Segments</option>
            {segments.map(s => <option key={s.id} value={s.id}>{s.name} ({s.matchingCount || 0})</option>)}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={async () => {
              const out = await api.syncEmailCrmLeads();
              onNotify('ok', `Synced ${out.synced} lead(s) from SocialManager CRM!`);
              onRefresh();
            }}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold flex items-center gap-1"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Sync CRM Leads
          </button>
          <button
            onClick={() => setShowImportModal(true)}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold flex items-center gap-1"
          >
            <Upload className="w-3.5 h-3.5" /> Import CSV/Excel
          </button>
          <a
            href={`${getApiBase()}/email/contacts/export${listFilter !== 'all' ? `?listId=${listFilter}` : ''}`}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold flex items-center gap-1"
          >
            <Download className="w-3.5 h-3.5" /> Export Excel
          </a>
          <button
            onClick={() => setShowSegmentModal(true)}
            className="px-3 py-1.5 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 font-semibold flex items-center gap-1"
          >
            <Filter className="w-3.5 h-3.5" /> New Segment
          </button>
          <button
            onClick={() => setShowAddModal(true)}
            className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1"
          >
            <UserPlus className="w-3.5 h-3.5" /> Add Contact
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs">
        <p className="text-slate-600">
          <strong className="text-emerald-700">{eligibleFilteredContacts.length} eligible</strong>
          <span className="mx-1.5">·</span>
          <strong className="text-rose-700">{excludedFilteredCount} excluded</strong>
          <span className="ml-1">in the current filtered view</span>
        </p>
        <span className="text-slate-500">{filteredContacts.length} contacts shown</span>
      </div>

      {selectedContactIds.size > 0 && (
        <div role="toolbar" aria-label="Bulk contact actions" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-indigo-50 p-3">
          <div className="font-semibold text-indigo-900">
            {selectedContactIds.size} eligible contact(s) selected
            {selectedContactIds.size > eligibleFilteredContacts.length && (
              <span className="ml-1 font-normal text-indigo-700">({selectedContactIds.size - eligibleFilteredContacts.filter((contact) => selectedContactIds.has(contact.id)).length} selected outside this filter)</span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSelectedContactIds(new Set())}
              className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 font-semibold text-indigo-800 hover:bg-indigo-100"
            >
              Deselect All
            </button>
            <button
              type="button"
              onClick={() => {
                if (!selectedRecipients.length) {
                  onNotify('err', 'No eligible selected recipients remain. Refresh contacts and select subscribed addresses.');
                  return;
                }
                setBulkComposerOpen(true);
              }}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700"
            >
              <Send className="h-3.5 w-3.5" /> Send Bulk Email
            </button>
          </div>
        </div>
      )}

      {/* Contacts Table */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase text-slate-500">
              <tr>
                <th className="py-2.5 px-3">
                  <label className="flex items-center gap-2 normal-case">
                    <input
                      type="checkbox"
                      aria-label="Select all eligible contacts in current view"
                      checked={allFilteredEligibleSelected}
                      disabled={eligibleFilteredContacts.length === 0}
                      onChange={(event) => setSelectedContactIds((current) =>
                        setContactSelection(current, eligibleFilteredContacts, event.target.checked)
                      )}
                      className="h-3.5 w-3.5 accent-indigo-600"
                    />
                    <span>Select all</span>
                  </label>
                </th>
                <th className="py-2.5 px-4">Contact</th>
                <th className="py-2.5 px-3">Company / Source</th>
                <th className="py-2.5 px-3">Lead Status</th>
                <th className="py-2.5 px-3">Score</th>
                <th className="py-2.5 px-3">Consent</th>
                <th className="py-2.5 px-3">Engagement</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredContacts.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-400">No contacts found. Add contacts or import a CSV/Excel file.</td>
                </tr>
              ) : (
                filteredContacts.map(c => (
                  <tr key={c.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-3">
                      <input
                        type="checkbox"
                        aria-label={`Select contact ${c.email}`}
                        checked={selectedContactIds.has(c.id)}
                        disabled={!eligibleFilteredIds.has(c.id)}
                        onChange={(event) => setSelectedContactIds((current) =>
                          setContactSelection(current, [c], event.target.checked)
                        )}
                        className="h-3.5 w-3.5 accent-indigo-600 disabled:cursor-not-allowed disabled:opacity-40"
                      />
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="font-bold text-slate-900">{c.name || c.email}</div>
                      <div className="text-[11px] text-slate-500 font-mono">{c.email}</div>
                      {c.tags?.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {c.tags.map((t, idx) => (
                            <span key={idx} className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold">{t}</span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-slate-700">{c.company || '—'}</div>
                      <div className="text-[10px] text-slate-400">{c.source}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <select
                        value={c.lead_status}
                        onChange={async e => {
                          await api.saveEmailContact({ id: c.id, email: c.email, lead_status: e.target.value });
                          onRefresh();
                        }}
                        className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-semibold capitalize"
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
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-bold">{c.lead_score}</span>
                    </td>
                    <td className="py-2.5 px-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        c.consent_status === 'subscribed' ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-rose-100 text-rose-800'
                      }`}>
                        {c.consent_status}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-[11px] text-slate-500">
                      {c.emails_sent_count || 0} sent • {c.emails_replied_count || 0} replies
                    </td>
                    <td className="py-2.5 px-4 text-right space-x-1.5">
                      <button
                        onClick={() => onQuickEmail(c.email, c.id)}
                        className="px-2 py-1 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold"
                      >
                        Email
                      </button>
                      {c.consent_status === 'subscribed' && (
                        <button
                          onClick={async () => {
                            try {
                              await api.addEmailSuppression(c.email, 'manual');
                              setSelectedContactIds((current) => setContactSelection(current, [c], false));
                              await onRefresh();
                            } catch (error: any) {
                              onNotify('err', error.message || 'Could not suppress this contact.');
                            }
                          }}
                          className="p-1 text-slate-400 hover:text-amber-600"
                          title="Suppress / Unsubscribe"
                        >
                          <ShieldOff className="w-3.5 h-3.5 inline" />
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          try {
                            await api.deleteEmailContact(c.id);
                            setSelectedContactIds((current) => setContactSelection(current, [c], false));
                            await onRefresh();
                          } catch (error: any) {
                            onNotify('err', error.message || 'Could not delete this contact.');
                          }
                        }}
                        className="p-1 text-slate-400 hover:text-rose-600"
                        title="Delete Contact"
                      >
                        <Trash2 className="w-3.5 h-3.5 inline" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Lists + Suppressions Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="font-bold text-slate-800">Contact Lists ({lists.length})</div>
          <div className="flex gap-2">
            <input
              value={newListName}
              onChange={e => setNewListName(e.target.value)}
              placeholder="New contact list name..."
              className="flex-1 px-3 py-1.5 rounded-xl border border-slate-200"
            />
            <button
              onClick={async () => {
                if (!newListName.trim()) return;
                await api.createEmailList(newListName.trim());
                setNewListName('');
                onRefresh();
              }}
              className="px-3 py-1.5 bg-slate-900 text-white rounded-xl font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Create List
            </button>
          </div>
          <div className="space-y-1.5 max-h-40 overflow-y-auto">
            {lists.map(l => (
              <div key={l.id} className="p-2 bg-slate-50 rounded-xl flex items-center justify-between">
                <span className="font-semibold text-slate-800">{l.name} ({l.member_count || 0} members)</span>
                <button onClick={async () => { await api.deleteEmailList(l.id); onRefresh(); }} className="text-slate-400 hover:text-rose-600">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="font-bold text-slate-800">Unsubscribe &amp; Suppression List ({suppressions.length})</div>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {suppressions.length === 0 ? (
              <p className="text-slate-400">No suppressed or unsubscribed addresses.</p>
            ) : (
              suppressions.map(s => (
                <div key={s.id} className="p-2 bg-rose-50/50 border border-rose-100 rounded-xl flex items-center justify-between">
                  <div>
                    <span className="font-mono font-semibold text-slate-800">{s.email}</span>
                    <span className="ml-2 text-[10px] uppercase font-bold text-rose-700">{s.reason}</span>
                  </div>
                  <button
                    onClick={async () => {
                      await api.removeEmailSuppression(s.email);
                      onRefresh();
                    }}
                    className="text-[11px] font-semibold text-indigo-700 hover:underline"
                  >
                    Re-subscribe
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Add Contact Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveContact} className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm text-slate-900">Add / Update Email Contact</span>
              <button type="button" onClick={() => setShowAddModal(false)}>✕</button>
            </div>
            <input required type="email" value={contactForm.email} onChange={e => setContactForm(f => ({ ...f, email: e.target.value }))} placeholder="Email Address *" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <input value={contactForm.name} onChange={e => setContactForm(f => ({ ...f, name: e.target.value }))} placeholder="Full Name" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="grid grid-cols-2 gap-2">
              <input value={contactForm.company} onChange={e => setContactForm(f => ({ ...f, company: e.target.value }))} placeholder="Company" className="px-3 py-2 rounded-xl border border-slate-200" />
              <input value={contactForm.phone} onChange={e => setContactForm(f => ({ ...f, phone: e.target.value }))} placeholder="Phone (for WhatsApp)" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <input value={contactForm.tags} onChange={e => setContactForm(f => ({ ...f, tags: e.target.value }))} placeholder="Tags (comma-separated, e.g. vip, webinar)" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <select value={contactForm.listId} onChange={e => setContactForm(f => ({ ...f, listId: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white">
              <option value="">-- Optional List --</option>
              {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <button type="submit" className="w-full py-2.5 bg-indigo-600 text-white rounded-xl font-bold">Save Contact</button>
          </form>
        </div>
      )}

      {/* CSV/Excel Import Wizard Modal */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-xl p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm text-slate-900">Import Contacts (.xlsx / .csv)</span>
              <button onClick={() => setShowImportModal(false)}>✕</button>
            </div>
            <label className="block border-2 border-dashed border-slate-300 rounded-xl p-5 text-center cursor-pointer hover:border-indigo-400">
              {importing ? <Loader2 className="w-5 h-5 animate-spin mx-auto text-indigo-600" /> : <Upload className="w-5 h-5 mx-auto text-slate-400" />}
              <span className="block font-semibold text-slate-700 mt-1">Choose .xlsx or .csv file</span>
              <input type="file" accept=".xlsx,.csv" className="hidden" onChange={e => e.target.files?.[0] && handleInspectSheet(e.target.files[0])} />
            </label>

            {inspectData && (
              <div className="space-y-3">
                <div className="font-bold text-slate-800">Map Columns ({inspectData.totalRows} rows found)</div>
                <div className="grid grid-cols-2 gap-2">
                  {(['email', 'name', 'company', 'phone', 'tags'] as const).map(field => (
                    <div key={field}>
                      <label className="block text-[11px] font-semibold capitalize text-slate-600 mb-0.5">{field} {field === 'email' ? '*' : ''}</label>
                      <select
                        value={colMap[field] || ''}
                        onChange={e => setColMap(m => ({ ...m, [field]: e.target.value }))}
                        className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                      >
                        <option value="">-- Ignore --</option>
                        {(inspectData.headers || []).map((h: string) => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select value={importListId} onChange={e => setImportListId(e.target.value)} className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white">
                    <option value="">-- Target List (optional) --</option>
                    {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                  <input value={importTags} onChange={e => setImportTags(e.target.value)} placeholder="Extra tags (comma separated)" className="px-2.5 py-1.5 rounded-lg border border-slate-200" />
                </div>
                <button onClick={handleConfirmImport} disabled={importing} className="w-full py-2.5 bg-indigo-600 text-white rounded-xl font-bold">
                  {importing ? 'Importing...' : 'Run Deduplicated Import'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Segment Builder Modal */}
      {showSegmentModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">Create Audience Segment</span>
              <button onClick={() => setShowSegmentModal(false)}>✕</button>
            </div>
            <input value={segForm.name} onChange={e => setSegForm(f => ({ ...f, name: e.target.value }))} placeholder="Segment Name *" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="grid grid-cols-2 gap-2">
              <select value={segForm.lead_status} onChange={e => setSegForm(f => ({ ...f, lead_status: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="all">Any Lead Status</option>
                <option value="new">New</option>
                <option value="interested">Interested</option>
                <option value="qualified">Qualified</option>
                <option value="customer">Customer</option>
              </select>
              <select value={segForm.engagement} onChange={e => setSegForm(f => ({ ...f, engagement: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="all">Any Engagement</option>
                <option value="opened">Opened Emails</option>
                <option value="replied">Replied to Emails</option>
                <option value="unengaged">Never Engaged</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input value={segForm.tag} onChange={e => setSegForm(f => ({ ...f, tag: e.target.value }))} placeholder="Contains Tag..." className="px-3 py-2 rounded-xl border border-slate-200" />
              <input type="number" value={segForm.min_score} onChange={e => setSegForm(f => ({ ...f, min_score: e.target.value }))} placeholder="Min Lead Score (e.g. 50)" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <button
              onClick={async () => {
                if (!segForm.name.trim()) return;
                await api.createEmailSegment({
                  name: segForm.name,
                  rules: {
                    lead_status: segForm.lead_status,
                    engagement: segForm.engagement,
                    tag: segForm.tag,
                    min_score: segForm.min_score ? Number(segForm.min_score) : undefined
                  }
                });
                setShowSegmentModal(false);
                onRefresh();
              }}
              className="w-full py-2.5 bg-indigo-600 text-white rounded-xl font-bold"
            >
              Save Dynamic Segment
            </button>
          </div>
        </div>
      )}

      <BulkEmailComposerModal
        open={bulkComposerOpen}
        accounts={accounts}
        recipients={selectedRecipients}
        excludedCount={excludedFilteredCount}
        onClose={() => {
          setBulkComposerOpen(false);
          setSelectedContactIds(new Set());
        }}
        onNotify={onNotify}
      />
    </div>
  );
};
