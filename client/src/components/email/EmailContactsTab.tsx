import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckSquare,
  ChevronDown,
  Download,
  Edit2,
  Eye,
  Filter,
  FolderMinus,
  FolderPlus,
  List,
  Loader2,
  Mail,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldOff,
  Tag,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import { MultiFileUploader } from '../MultiFileUploader';
import {
  eligibleContactRecipients,
  normalizeRecipientEmail,
  pruneContactSelection,
  setContactSelection
} from './recipientSelection';
import { BulkEmailComposerModal } from './BulkEmailComposerModal';
import { ConfirmDialog, InfoHint } from './emailUiUtils';
import {
  autoDetectContactColumns,
  buildContactImportPreview,
  type ContactColumnMapping,
  type InspectedSpreadsheetData
} from './contactImportUtils';

interface EmailContactsTabProps {
  accounts: EmailAccount[];
  contacts: EmailContact[];
  lists: any[];
  segments: any[];
  onRefresh: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  onQuickEmail: (email: string, contactId: number) => void;
  initialAction?: string | null;
  onClearInitialAction?: () => void;
}

const LEAD_STATUS_OPTIONS = [
  { value: 'new', label: 'New' },
  { value: 'contacted', label: 'Contacted' },
  { value: 'engaged', label: 'Engaged' },
  { value: 'interested', label: 'Interested' },
  { value: 'qualified', label: 'Qualified' },
  { value: 'customer', label: 'Customer' },
  { value: 'converted', label: 'Converted' },
  { value: 'lost', label: 'Lost' }
];

export const EmailContactsTab: React.FC<EmailContactsTabProps> = ({
  accounts,
  contacts,
  lists,
  segments,
  onRefresh,
  onNotify,
  onQuickEmail,
  initialAction,
  onClearInitialAction
}) => {
  const [subView, setSubView] = useState<'contacts' | 'lists' | 'segments' | 'suppressions'>('contacts');
  const [search, setSearch] = useState('');
  const [listFilter, setListFilter] = useState('all');
  const [segmentFilter, setSegmentFilter] = useState('all');
  const [leadStatusFilter, setLeadStatusFilter] = useState('all');
  const [filteredContacts, setFilteredContacts] = useState<EmailContact[]>(contacts);
  const [suppressions, setSuppressions] = useState<any[]>([]);
  const [selectedContactIds, setSelectedContactIds] = useState<Set<number>>(new Set());
  const [bulkComposerOpen, setBulkComposerOpen] = useState(false);

  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [bulkActionsMenuOpen, setBulkActionsMenuOpen] = useState(false);
  const [bulkErrorReport, setBulkErrorReport] = useState<{
    action: string;
    succeededCount: number;
    failed: Array<{ id: number; label: string; error: string }>;
  } | null>(null);
  const [bulkStatusModalOpen, setBulkStatusModalOpen] = useState(false);
  const [bulkLeadStatus, setBulkLeadStatus] = useState('qualified');
  const [bulkListModalAction, setBulkListModalAction] = useState<'add' | 'remove' | null>(null);
  const [bulkTargetListId, setBulkTargetListId] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [detailContact, setDetailContact] = useState<EmailContact | null>(null);
  const [editingContactId, setEditingContactId] = useState<number | null>(null);

  const [newListName, setNewListName] = useState('');
  const [newListDescription, setNewListDescription] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showSegmentModal, setShowSegmentModal] = useState(false);

  // Confirmation dialog state
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Add/Edit Contact Form
  const [contactForm, setContactForm] = useState({
    email: '',
    name: '',
    company: '',
    phone: '',
    job_title: '',
    lead_status: 'new',
    tags: '',
    notes: '',
    listId: ''
  });

  // Spreadsheet Import Wizard State
  const [inspectData, setInspectData] = useState<InspectedSpreadsheetData | null>(null);
  const [selectedImportFileName, setSelectedImportFileName] = useState<string>('');
  const [importError, setImportError] = useState<string | null>(null);
  const [colMap, setColMap] = useState<ContactColumnMapping>({
    email: '',
    name: '',
    phone: '',
    company: '',
    job_title: '',
    website: '',
    tags: ''
  });
  const [importListId, setImportListId] = useState('');
  const [importTags, setImportTags] = useState('');
  const [importing, setImporting] = useState(false);

  const importPreview = useMemo(() => {
    if (!inspectData) return null;
    const rawRows = inspectData.rows && inspectData.rows.length > 0
      ? inspectData.rows
      : (inspectData.previewRows || []);
    return buildContactImportPreview(inspectData.headers || [], rawRows, colMap, contacts);
  }, [inspectData, colMap, contacts]);

  // Segment Builder Form
  const [segForm, setSegForm] = useState({
    name: '',
    lead_status: 'all',
    source: 'all',
    tag: '',
    engagement: 'all',
    min_score: ''
  });

  useEffect(() => {
    if (initialAction === 'add-contact') {
      setEditingContactId(null);
      setContactForm({ email: '', name: '', company: '', phone: '', job_title: '', lead_status: 'new', tags: '', notes: '', listId: '' });
      setShowAddModal(true);
      onClearInitialAction?.();
    }
  }, [initialAction]);

  const loadFiltered = async () => {
    try {
      const params: Record<string, string> = {};
      if (search.trim()) params.search = search.trim();
      if (listFilter !== 'all') params.listId = listFilter;
      if (segmentFilter !== 'all') params.segmentId = segmentFilter;
      if (leadStatusFilter !== 'all') params.lead_status = leadStatusFilter;
      const [cRows, supRows] = await Promise.all([api.getEmailContacts(params), api.getEmailSuppressions()]);
      setFilteredContacts(cRows);
      setSuppressions(supRows);
    } catch {}
  };

  useEffect(() => {
    const timer = window.setTimeout(() => loadFiltered(), 200);
    return () => window.clearTimeout(timer);
  }, [contacts, listFilter, segmentFilter, leadStatusFilter, search]);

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

  const openEditContact = (c: EmailContact) => {
    setEditingContactId(c.id);
    setContactForm({
      email: c.email || '',
      name: c.name || '',
      company: c.company || '',
      phone: c.phone || '',
      job_title: c.job_title || '',
      lead_status: c.lead_status || 'new',
      tags: Array.isArray(c.tags) ? c.tags.join(', ') : '',
      notes: c.notes || '',
      listId: ''
    });
    setShowAddModal(true);
  };

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.saveEmailContact({
        ...(editingContactId ? { id: editingContactId } : {}),
        ...contactForm,
        tags: contactForm.tags.split(',').map(x => x.trim()).filter(Boolean),
        listId: contactForm.listId ? Number(contactForm.listId) : undefined
      });
      setShowAddModal(false);
      setEditingContactId(null);
      setContactForm({ email: '', name: '', company: '', phone: '', job_title: '', lead_status: 'new', tags: '', notes: '', listId: '' });
      onNotify('ok', 'Contact saved!');
      onRefresh();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const [batchImportFiles, setBatchImportFiles] = useState<File[]>([]);
  const [batchImportProgress, setBatchImportProgress] = useState(0);
  const [batchImportSummary, setBatchImportSummary] = useState<any | null>(null);

  const handleInspectSheet = async (file: File) => {
    setImportError(null);
    setInspectData(null);
    setSelectedImportFileName(file.name);

    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) {
      const msg = 'Unsupported file format. Please select a .xlsx, .xls, or .csv spreadsheet.';
      setImportError(msg);
      onNotify('err', msg);
      return;
    }
    if (file.size === 0) {
      const msg = 'The selected file is empty. Choose a spreadsheet with contact rows.';
      setImportError(msg);
      onNotify('err', msg);
      return;
    }

    setImporting(true);
    try {
      const res: InspectedSpreadsheetData = await api.inspectEmailContactsSheet(file);
      const headers = Array.isArray(res.headers) ? res.headers : [];
      const rows = Array.isArray(res.rows) ? res.rows : (Array.isArray(res.previewRows) ? res.previewRows : []);
      if (headers.length === 0 || rows.length === 0) {
        throw new Error('No contact rows were detected in the selected spreadsheet.');
      }

      const detected = autoDetectContactColumns(headers);
      const suggested = res.suggestedMapping || {};
      setColMap({
        email: suggested.email || detected.email || '',
        name: suggested.name || detected.name || '',
        phone: suggested.phone || detected.phone || '',
        company: suggested.company || detected.company || '',
        job_title: suggested.job_title || detected.job_title || '',
        website: suggested.website || detected.website || '',
        tags: suggested.tags || detected.tags || ''
      });
      setInspectData({ ...res, headers, rows });
    } catch (err: any) {
      const msg = err?.message || 'Could not read the selected spreadsheet.';
      setImportError(msg);
      onNotify('err', msg);
    } finally {
      setImporting(false);
    }
  };

  const handleBatchContactsImport = async () => {
    if (batchImportFiles.length === 0) return;
    setImportError(null);
    setBatchImportSummary(null);
    setImporting(true);
    setBatchImportProgress(5);
    try {
      const res = await api.batchImportEmailContacts(batchImportFiles, {
        listIds: importListId ? [Number(importListId)] : undefined,
        tags: importTags.split(',').map(x => x.trim()).filter(Boolean),
        onProgress: setBatchImportProgress
      });
      setBatchImportSummary(res);
      const totalFiles = res.summary?.total ?? batchImportFiles.length;
      const succeededFiles = res.summary?.succeeded ?? totalFiles;
      const failedFiles = res.summary?.failed ?? 0;
      onNotify(
        failedFiles > 0 && succeededFiles === 0 ? 'err' : 'ok',
        `Imported ${res.created || 0} new and ${res.updated || 0} updated contact(s) across ${succeededFiles}/${totalFiles} file(s).`
      );
      onRefresh();
    } catch (err: any) {
      const msg = err?.message || 'Batch import failed.';
      setImportError(msg);
      onNotify('err', msg);
    } finally {
      setImporting(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!inspectData?.filePath || !colMap.email) {
      const msg = 'Select an Email column before importing.';
      setImportError(msg);
      onNotify('err', msg);
      return;
    }
    if (importPreview && importPreview.validCount === 0) {
      const msg = 'No valid email addresses found to import. Check your Email column mapping.';
      setImportError(msg);
      onNotify('err', msg);
      return;
    }
    setImportError(null);
    setImporting(true);
    try {
      const res = await api.importEmailContactsSheet({
        filePath: inspectData.filePath,
        mapping: colMap,
        listId: importListId ? Number(importListId) : undefined,
        tags: importTags
      });
      onNotify(
        'ok',
        `Imported contacts: ${res.created} new, ${res.updated} updated${res.skippedInvalid ? `, ${res.skippedInvalid} invalid skipped` : ''}.`
      );
      setShowImportModal(false);
      setInspectData(null);
      setSelectedImportFileName('');
      onRefresh();
    } catch (err: any) {
      const msg = err?.message || 'Import failed.';
      setImportError(msg);
      onNotify('err', msg);
    } finally {
      setImporting(false);
    }
  };

  const requestDeleteContact = (c: EmailContact) => {
    setConfirmState({
      title: `Delete ${c.name || c.email}?`,
      description: `This removes ${c.email} from your contacts and lists. This action cannot be undone.`,
      confirmLabel: 'Delete Contact',
      onConfirm: async () => {
        await api.deleteEmailContact(c.id);
        setSelectedContactIds((current) => setContactSelection(current, [c], false));
        if (detailContact?.id === c.id) setDetailContact(null);
        onNotify('ok', `Deleted ${c.email}.`);
        await onRefresh();
      }
    });
  };

  const getSelectedTargets = () => {
    const byId = new Map(contacts.map(c => [c.id, c]));
    return Array.from(selectedContactIds).map(id => byId.get(id)).filter((c): c is EmailContact => Boolean(c));
  };

  const handleBulkDeleteSelected = () => {
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    setBulkActionsMenuOpen(false);
    setBulkErrorReport(null);
    const hiddenSelectedCount = Math.max(0, targets.length - targets.filter(c => eligibleFilteredIds.has(c.id)).length);
    setConfirmState({
      title: `Delete ${targets.length} selected contact(s)?`,
      description: `You are about to permanently remove ${targets.length} selected contact(s) from your workspace. This action cannot be undone.${hiddenSelectedCount > 0 ? ` (${hiddenSelectedCount} selected contact(s) are currently hidden by active filters.)` : ''}`,
      confirmLabel: `Delete ${targets.length} Contact(s)`,
      onConfirm: async () => {
        const targetIds = targets.map(c => c.id);
        let deletedIds: number[] = [];
        let failedItems: Array<{ id: number; label: string; error: string }> = [];

        if (typeof (api as any).bulkDeleteEmailContacts === 'function') {
          const res = await (api as any).bulkDeleteEmailContacts(targetIds);
          deletedIds = Array.isArray(res?.deletedIds) ? res.deletedIds : [];
          const rawFailed = Array.isArray(res?.failed) ? res.failed : [];
          failedItems = rawFailed.map((f: any) => {
            const match = targets.find(t => t.id === f.id);
            return {
              id: f.id,
              label: match ? `${match.name ? `${match.name} (${match.email})` : match.email}` : `Contact #${f.id}`,
              error: f.error || 'Delete failed'
            };
          });
        } else {
          for (const c of targets) {
            try {
              await api.deleteEmailContact(c.id);
              deletedIds.push(c.id);
            } catch (err: any) {
              failedItems.push({
                id: c.id,
                label: c.name ? `${c.name} (${c.email})` : c.email,
                error: err?.message || 'Delete failed'
              });
            }
          }
        }

        if (deletedIds.length > 0) {
          setSelectedContactIds(current => {
            const next = new Set(current);
            deletedIds.forEach(id => next.delete(id));
            return next;
          });
          if (detailContact && deletedIds.includes(detailContact.id)) {
            setDetailContact(null);
          }
          await onRefresh();
        }

        if (failedItems.length > 0) {
          setBulkErrorReport({
            action: 'Bulk Delete',
            succeededCount: deletedIds.length,
            failed: failedItems
          });
          onNotify(
            'err',
            `Deleted ${deletedIds.length} contact(s), but ${failedItems.length} could not be deleted.`
          );
        } else {
          onNotify('ok', `Deleted ${deletedIds.length} contact(s).`);
        }
      }
    });
  };

  const handleBulkSuppressSelected = () => {
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    setBulkActionsMenuOpen(false);
    setConfirmState({
      title: `Unsubscribe ${targets.length} contact(s)?`,
      description: 'They will be added to your Suppression List and excluded from future campaigns.',
      confirmLabel: 'Unsubscribe Selected',
      onConfirm: async () => {
        for (const c of targets) {
          await api.addEmailSuppression(c.email, 'manual');
        }
        setSelectedContactIds(new Set());
        onNotify('ok', `Suppressed ${targets.length} contact(s).`);
        await onRefresh();
      }
    });
  };

  const handleConfirmBulkStatusChange = async () => {
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    setBulkBusy(true);
    setBulkErrorReport(null);
    try {
      const targetIds = targets.map(c => c.id);
      let updatedIds: number[] = [];
      let failedItems: Array<{ id: number; label: string; error: string }> = [];

      if (typeof (api as any).bulkUpdateEmailContactsStatus === 'function') {
        const res = await (api as any).bulkUpdateEmailContactsStatus(targetIds, bulkLeadStatus);
        updatedIds = Array.isArray(res?.updatedIds) ? res.updatedIds : [];
        failedItems = (Array.isArray(res?.failed) ? res.failed : []).map((f: any) => {
          const match = targets.find(t => t.id === f.id);
          return {
            id: f.id,
            label: match ? match.email : `Contact #${f.id}`,
            error: f.error || 'Update failed'
          };
        });
      } else {
        for (const c of targets) {
          try {
            await api.saveEmailContact({ id: c.id, email: c.email, lead_status: bulkLeadStatus });
            updatedIds.push(c.id);
          } catch (err: any) {
            failedItems.push({ id: c.id, label: c.email, error: err?.message || 'Update failed' });
          }
        }
      }

      if (updatedIds.length > 0) {
        await onRefresh();
      }
      setBulkStatusModalOpen(false);
      if (failedItems.length > 0) {
        setBulkErrorReport({ action: 'Change Lead Status', succeededCount: updatedIds.length, failed: failedItems });
        onNotify('err', `Updated ${updatedIds.length} contact(s); ${failedItems.length} failed.`);
      } else {
        setSelectedContactIds(new Set());
        onNotify('ok', `Updated lead status to "${bulkLeadStatus}" for ${updatedIds.length} contact(s).`);
      }
    } catch (err: any) {
      onNotify('err', err?.message || 'Bulk lead status update failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleConfirmBulkListAction = async () => {
    if (!bulkListModalAction || !bulkTargetListId) return;
    const targets = getSelectedTargets();
    if (targets.length === 0) return;
    setBulkBusy(true);
    try {
      const targetIds = targets.map(c => c.id);
      const res = await (api as any).bulkUpdateEmailContactsList(targetIds, Number(bulkTargetListId), bulkListModalAction);
      setBulkListModalAction(null);
      setSelectedContactIds(new Set());
      onNotify(
        'ok',
        bulkListModalAction === 'add'
          ? `Added ${res.affectedCount} contact(s) to ${res.listName || 'the selected list'}.`
          : `Removed ${res.affectedCount} contact(s) from ${res.listName || 'the selected list'}.`
      );
      await onRefresh();
    } catch (err: any) {
      onNotify('err', err?.message || 'Could not update list membership');
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {/* Sub-navigation Tabs for Contacts / Lists / Segments / Unsubscribed */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'contacts', label: `All Contacts (${contacts.length})`, icon: Users },
            { id: 'lists', label: `Lists (${lists.length})`, icon: List },
            { id: 'segments', label: `Segments (${segments.length})`, icon: Filter },
            { id: 'suppressions', label: `Unsubscribed (${suppressions.length})`, icon: ShieldOff }
          ].map(tab => {
            const Icon = tab.icon;
            const active = subView === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubView(tab.id as any)}
                className={`px-3 py-2 rounded-xl font-semibold flex items-center gap-1.5 transition ${
                  active ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Essential Top Actions + Actions Menu */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5"
          >
            <Upload className="w-3.5 h-3.5" /> Import Contacts
          </button>

          <a
            href={`${getApiBase()}/email/contacts/export${listFilter !== 'all' ? `?listId=${listFilter}` : ''}`}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" /> Export Contacts
          </a>

          {/* Clearly Labelled Actions Menu for secondary/advanced actions */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setActionsMenuOpen(v => !v)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5"
            >
              <span>Actions</span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>
            {actionsMenuOpen && (
              <div className="absolute right-0 mt-1 w-52 bg-white border border-slate-200 rounded-xl shadow-lg py-1 z-30">
                <button
                  type="button"
                  onClick={async () => {
                    setActionsMenuOpen(false);
                    try {
                      const out = await api.syncEmailCrmLeads();
                      onNotify('ok', `Synced ${out.synced} lead(s) from SocialManager CRM.`);
                      onRefresh();
                    } catch (err: any) {
                      onNotify('err', err.message || 'CRM sync failed');
                    }
                  }}
                  className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-indigo-600" /> Sync Leads from CRM
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setShowSegmentModal(true);
                  }}
                  className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                >
                  <Filter className="w-3.5 h-3.5 text-indigo-600" /> Create Smart Segment
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setSubView('lists');
                  }}
                  className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                >
                  <List className="w-3.5 h-3.5 text-slate-500" /> Manage Lists
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setSubView('suppressions');
                  }}
                  className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                >
                  <ShieldOff className="w-3.5 h-3.5 text-rose-500" /> View Unsubscribed List
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setEditingContactId(null);
              setContactForm({ email: '', name: '', company: '', phone: '', job_title: '', lead_status: 'new', tags: '', notes: '', listId: '' });
              setShowAddModal(true);
            }}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5"
          >
            <UserPlus className="w-3.5 h-3.5" /> Add Contact
          </button>
        </div>
      </div>

      {/* VIEW 1: CONTACTS DIRECTORY */}
      {subView === 'contacts' && (
        <div className="space-y-4">
          {/* Simple Search & Filter Bar */}
          <div className="bg-white border border-slate-200 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 flex-1">
              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search by name, email, or company..."
                  aria-label="Search contacts"
                  className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 outline-none focus:border-indigo-500"
                />
              </div>

              <select
                aria-label="Filter by list"
                value={listFilter}
                onChange={e => setListFilter(e.target.value)}
                className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">All Lists</option>
                {lists.map(l => <option key={l.id} value={l.id}>{l.name} ({l.member_count || 0})</option>)}
              </select>

              <select
                aria-label="Filter by segment"
                value={segmentFilter}
                onChange={e => setSegmentFilter(e.target.value)}
                className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">All Segments</option>
                {segments.map(s => <option key={s.id} value={s.id}>{s.name} ({s.matchingCount || 0})</option>)}
              </select>

              <select
                aria-label="Filter by lead status"
                value={leadStatusFilter}
                onChange={e => setLeadStatusFilter(e.target.value)}
                className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="all">All Lead Statuses</option>
                {LEAD_STATUS_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div className="text-xs text-slate-600 flex items-center gap-2">
                <strong className="text-emerald-700">{eligibleFilteredContacts.length} eligible</strong>
                <span>·</span>
                <strong className="text-rose-700">{excludedFilteredCount} excluded</strong>
                <InfoHint text="Eligible contacts have valid email addresses and are subscribed. Unsubscribed or bounced addresses are automatically excluded from marketing sends." />
              </div>

              {/* Always-visible Bulk Actions Menu */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setBulkActionsMenuOpen(v => !v)}
                  className={`px-3 py-1.5 rounded-xl border font-semibold flex items-center gap-1.5 transition ${
                    selectedContactIds.size > 0
                      ? 'border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <CheckSquare className="w-3.5 h-3.5" />
                  <span>Bulk Actions{selectedContactIds.size > 0 ? ` (${selectedContactIds.size})` : ''}</span>
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                {bulkActionsMenuOpen && (
                  <div className="absolute right-0 mt-1 w-60 bg-white border border-slate-200 rounded-xl shadow-lg py-1.5 z-30">
                    {selectedContactIds.size === 0 ? (
                      <div className="px-3 py-2 space-y-2">
                        <p className="text-[11px] text-slate-500">
                          Select contacts using checkboxes below, or select everyone in your current view.
                        </p>
                        <button
                          type="button"
                          disabled={eligibleFilteredContacts.length === 0}
                          onClick={() => {
                            setSelectedContactIds((current) =>
                              setContactSelection(current, eligibleFilteredContacts, true)
                            );
                            setBulkActionsMenuOpen(false);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold text-left disabled:opacity-40"
                        >
                          Select All in Current View ({eligibleFilteredContacts.length})
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          {selectedContactIds.size} Selected
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setBulkActionsMenuOpen(false);
                            setBulkStatusModalOpen(true);
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700 font-semibold"
                        >
                          <Tag className="w-3.5 h-3.5 text-indigo-600" /> Change Lead Status
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setBulkActionsMenuOpen(false);
                            setBulkTargetListId(lists[0]?.id ? String(lists[0].id) : '');
                            setBulkListModalAction('add');
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700 font-semibold"
                        >
                          <FolderPlus className="w-3.5 h-3.5 text-emerald-600" /> Add to List
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setBulkActionsMenuOpen(false);
                            setBulkTargetListId(lists[0]?.id ? String(lists[0].id) : '');
                            setBulkListModalAction('remove');
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700 font-semibold"
                        >
                          <FolderMinus className="w-3.5 h-3.5 text-slate-600" /> Remove from List
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setBulkActionsMenuOpen(false);
                            if (!selectedRecipients.length) {
                              onNotify('err', 'No eligible selected recipients remain. Refresh contacts and select subscribed addresses.');
                              return;
                            }
                            setBulkComposerOpen(true);
                          }}
                          className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-indigo-700 font-semibold"
                        >
                          <Send className="w-3.5 h-3.5" /> Send Bulk Email
                        </button>
                        <button
                          type="button"
                          onClick={handleBulkSuppressSelected}
                          className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-amber-700 font-semibold"
                        >
                          <ShieldOff className="w-3.5 h-3.5" /> Unsubscribe Selected
                        </button>
                        <div className="my-1 border-t border-slate-100" />
                        <button
                          type="button"
                          onClick={handleBulkDeleteSelected}
                          className="w-full px-3 py-2 text-left hover:bg-rose-50 flex items-center gap-2 text-rose-600 font-semibold"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Bulk Delete ({selectedContactIds.size})
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Partial failure error banner for bulk operations */}
          {bulkErrorReport && (
            <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-3.5 space-y-1.5">
              <div className="flex items-center justify-between">
                <div className="font-bold text-rose-900 flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 text-rose-600" />
                  <span>
                    {bulkErrorReport.action}: {bulkErrorReport.succeededCount} succeeded, {bulkErrorReport.failed.length} could not be processed
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setBulkErrorReport(null)}
                  className="text-rose-700 hover:text-rose-900 text-[11px] font-semibold"
                >
                  Dismiss
                </button>
              </div>
              <ul className="text-[11px] text-rose-800 list-disc list-inside space-y-0.5">
                {bulkErrorReport.failed.map((f, idx) => (
                  <li key={`${f.id}-${idx}`}>
                    <strong>{f.label}</strong>: {f.error}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Bulk Selection Toolbar */}
          {selectedContactIds.size > 0 && (
            <div role="toolbar" aria-label="Bulk contact actions" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-indigo-50 p-3">
              <div className="font-semibold text-indigo-900">
                {selectedContactIds.size} eligible contact(s) selected
                {selectedContactIds.size > eligibleFilteredContacts.length && (
                  <span className="ml-1 font-normal text-indigo-700">
                    ({selectedContactIds.size - eligibleFilteredContacts.filter((contact) => selectedContactIds.has(contact.id)).length} selected outside this filter)
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedContactIds(new Set())}
                  className="rounded-xl border border-indigo-200 bg-white px-3 py-1.5 font-semibold text-indigo-800 hover:bg-indigo-100"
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
                  className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 font-bold text-white hover:bg-indigo-700"
                >
                  <Send className="h-3.5 w-3.5" /> Send Bulk Email
                </button>
                <button
                  type="button"
                  onClick={handleBulkDeleteSelected}
                  className="flex items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-3 py-1.5 font-semibold text-rose-700 hover:bg-rose-50"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete Selected ({selectedContactIds.size})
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
                      <label className="flex items-center gap-2 normal-case cursor-pointer">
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
                    <th className="py-2.5 px-3">Company</th>
                    <th className="py-2.5 px-3">Lead Status</th>
                    <th className="py-2.5 px-3">Subscription</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredContacts.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center space-y-2">
                        <Users className="w-8 h-8 text-slate-300 mx-auto" />
                        <div className="font-semibold text-slate-700">No contacts match your filters</div>
                        <p className="text-[11px] text-slate-400">
                          Click "Add Contact" or "Import Contacts" above to build your audience.
                        </p>
                      </td>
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
                          <button
                            type="button"
                            onClick={() => setDetailContact(c)}
                            className="text-left group"
                          >
                            <div className="font-bold text-slate-900 group-hover:text-indigo-600">{c.name || c.email}</div>
                            <div className="text-[11px] text-slate-500 font-mono">{c.email}</div>
                          </button>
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
                          {c.job_title && <div className="text-[10px] text-slate-400">{c.job_title}</div>}
                        </td>
                        <td className="py-2.5 px-3">
                          <select
                            aria-label={`Lead status for ${c.email}`}
                            value={c.lead_status}
                            onChange={async e => {
                              await api.saveEmailContact({ id: c.id, email: c.email, lead_status: e.target.value });
                              onRefresh();
                            }}
                            className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-semibold capitalize"
                          >
                            {LEAD_STATUS_OPTIONS.map(opt => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2.5 px-3">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            c.consent_status === 'subscribed' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                          }`}>
                            {c.consent_status}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right space-x-1">
                          <button
                            type="button"
                            onClick={() => setDetailContact(c)}
                            className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            title="View Contact Details"
                          >
                            <Eye className="w-3.5 h-3.5 inline" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onQuickEmail(c.email, c.id)}
                            className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-semibold"
                          >
                            Email
                          </button>
                          {c.consent_status === 'subscribed' && (
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await api.addEmailSuppression(c.email, 'manual');
                                  setSelectedContactIds((current) => setContactSelection(current, [c], false));
                                  onNotify('ok', `${c.email} unsubscribed.`);
                                  await onRefresh();
                                } catch (error: any) {
                                  onNotify('err', error.message || 'Could not suppress this contact.');
                                }
                              }}
                              className="p-1.5 text-slate-400 hover:text-amber-600"
                              title="Unsubscribe / Suppress"
                            >
                              <ShieldOff className="w-3.5 h-3.5 inline" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => requestDeleteContact(c)}
                            className="p-1.5 text-slate-400 hover:text-rose-600"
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
        </div>
      )}

      {/* VIEW 2: LISTS */}
      {subView === 'lists' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Contact Lists</h3>
            <p className="text-xs text-slate-500">Group contacts into simple mailing lists (like "Newsletter Subscribers" or "VIP Customers").</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              value={newListName}
              onChange={e => setNewListName(e.target.value)}
              placeholder="List name (e.g. Monthly Newsletter)"
              className="px-3 py-2 rounded-xl border border-slate-200"
            />
            <input
              value={newListDescription}
              onChange={e => setNewListDescription(e.target.value)}
              placeholder="Short description (optional)"
              className="px-3 py-2 rounded-xl border border-slate-200"
            />
            <button
              type="button"
              onClick={async () => {
                if (!newListName.trim()) return;
                await api.createEmailList(newListName.trim(), newListDescription.trim());
                setNewListName('');
                setNewListDescription('');
                onNotify('ok', 'Contact list created.');
                onRefresh();
              }}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center justify-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> Create List
            </button>
          </div>

          {lists.length === 0 ? (
            <div className="p-8 text-center text-slate-400 border border-dashed border-slate-200 rounded-xl">
              No contact lists created yet. Create a list above to organize your contacts.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl">
              {lists.map(l => (
                <div key={l.id} className="p-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-bold text-slate-900">{l.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {l.member_count || 0} member(s) {l.description ? `· ${l.description}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setListFilter(String(l.id));
                        setSubView('contacts');
                      }}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                    >
                      View Contacts
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmState({
                        title: `Delete list "${l.name}"?`,
                        description: 'Contacts themselves will remain in your directory, only the list grouping is removed.',
                        confirmLabel: 'Delete List',
                        onConfirm: async () => {
                          await api.deleteEmailList(l.id);
                          onNotify('ok', 'List deleted.');
                          await onRefresh();
                        }
                      })}
                      className="p-1.5 text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: SEGMENTS */}
      {subView === 'segments' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Smart Segments</h3>
              <p className="text-xs text-slate-500">Segments automatically group contacts based on rules like lead status, tags, or email engagement.</p>
            </div>
            <button
              type="button"
              onClick={() => setShowSegmentModal(true)}
              className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> New Segment
            </button>
          </div>

          {segments.length === 0 ? (
            <div className="p-8 text-center text-slate-400 border border-dashed border-slate-200 rounded-xl">
              No segments yet. Create a segment to target engaged leads or specific tags.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl">
              {segments.map(s => (
                <div key={s.id} className="p-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-bold text-slate-900">{s.name}</div>
                    <div className="text-[11px] text-slate-500">{s.matchingCount || 0} matching contact(s)</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSegmentFilter(String(s.id));
                        setSubView('contacts');
                      }}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                    >
                      View Contacts
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmState({
                        title: `Delete segment "${s.name}"?`,
                        description: 'This removes the saved filter rule. Your contacts are not deleted.',
                        confirmLabel: 'Delete Segment',
                        onConfirm: async () => {
                          await api.deleteEmailSegment(s.id);
                          onNotify('ok', 'Segment deleted.');
                          await onRefresh();
                        }
                      })}
                      className="p-1.5 text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 4: UNSUBSCRIBED / SUPPRESSION LIST */}
      {subView === 'suppressions' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Unsubscribed &amp; Suppressed Contacts ({suppressions.length})</h3>
            <p className="text-xs text-slate-500">These email addresses are blocked from marketing campaigns to respect opt-outs and protect your sender reputation.</p>
          </div>
          {suppressions.length === 0 ? (
            <p className="text-slate-400 py-8 text-center">No unsubscribed or suppressed addresses.</p>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl">
              {suppressions.map(s => (
                <div key={s.id} className="p-3 flex items-center justify-between gap-2">
                  <div>
                    <span className="font-mono font-semibold text-slate-800">{s.email}</span>
                    <span className="ml-2 px-2 py-0.5 rounded bg-rose-50 text-[10px] uppercase font-bold text-rose-700">{s.reason}</span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.removeEmailSuppression(s.email);
                      onNotify('ok', `Re-subscribed ${s.email}.`);
                      onRefresh();
                    }}
                    className="px-2.5 py-1 rounded-lg border border-indigo-200 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-50"
                  >
                    Re-subscribe
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Contact Details Drawer / Modal */}
      {detailContact && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-lg p-5 space-y-4">
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">{detailContact.name || detailContact.email}</h3>
                <p className="text-xs font-mono text-slate-500">{detailContact.email}</p>
              </div>
              <button type="button" onClick={() => setDetailContact(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 rounded-xl p-3.5 border border-slate-200">
              <div>
                <span className="text-slate-400 block">Company</span>
                <span className="font-semibold text-slate-800">{detailContact.company || '—'}</span>
              </div>
              <div>
                <span className="text-slate-400 block">Job Title</span>
                <span className="font-semibold text-slate-800">{detailContact.job_title || '—'}</span>
              </div>
              <div>
                <span className="text-slate-400 block">Phone</span>
                <span className="font-semibold text-slate-800">{detailContact.phone || '—'}</span>
              </div>
              <div>
                <span className="text-slate-400 block">Lead Status</span>
                <span className="font-semibold text-slate-800 capitalize">{detailContact.lead_status}</span>
              </div>
              <div>
                <span className="text-slate-400 block">Subscription</span>
                <span className="font-semibold text-slate-800 capitalize">{detailContact.consent_status}</span>
              </div>
              <div>
                <span className="text-slate-400 block">Engagement</span>
                <span className="font-semibold text-slate-800">
                  {detailContact.emails_sent_count || 0} sent · {detailContact.emails_replied_count || 0} replies
                </span>
              </div>
            </div>

            {detailContact.tags?.length > 0 && (
              <div className="space-y-1">
                <span className="text-[11px] font-bold text-slate-500 uppercase">Tags</span>
                <div className="flex flex-wrap gap-1.5">
                  {detailContact.tags.map((t, i) => (
                    <span key={i} className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-semibold">{t}</span>
                  ))}
                </div>
              </div>
            )}

            {detailContact.notes && (
              <div className="space-y-1">
                <span className="text-[11px] font-bold text-slate-500 uppercase">Notes</span>
                <p className="text-xs text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-200">{detailContact.notes}</p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => {
                  const target = detailContact;
                  setDetailContact(null);
                  requestDeleteContact(target);
                }}
                className="px-3 py-2 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 font-semibold flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const target = detailContact;
                    setDetailContact(null);
                    openEditContact(target);
                  }}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1"
                >
                  <Edit2 className="w-3.5 h-3.5" /> Edit Details
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = detailContact;
                    setDetailContact(null);
                    onQuickEmail(target.email, target.id);
                  }}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5"
                >
                  <Mail className="w-3.5 h-3.5" /> Send Email
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Contact Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleSaveContact} className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm text-slate-900">
                {editingContactId ? 'Edit Contact Details' : 'Add New Contact'}
              </span>
              <button type="button" onClick={() => setShowAddModal(false)}>✕</button>
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Email Address *</label>
              <input
                required
                type="email"
                value={contactForm.email}
                onChange={e => setContactForm(f => ({ ...f, email: e.target.value }))}
                placeholder="name@company.com"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Full Name</label>
              <input
                value={contactForm.name}
                onChange={e => setContactForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Sarah Jenkins"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Company</label>
                <input
                  value={contactForm.company}
                  onChange={e => setContactForm(f => ({ ...f, company: e.target.value }))}
                  placeholder="Company name"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Phone</label>
                <input
                  value={contactForm.phone}
                  onChange={e => setContactForm(f => ({ ...f, phone: e.target.value }))}
                  placeholder="+1 555..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Lead Status</label>
                <select
                  value={contactForm.lead_status}
                  onChange={e => setContactForm(f => ({ ...f, lead_status: e.target.value }))}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                >
                  {LEAD_STATUS_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Add to List</label>
                <select
                  value={contactForm.listId}
                  onChange={e => setContactForm(f => ({ ...f, listId: e.target.value }))}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                >
                  <option value="">-- Optional --</option>
                  {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Tags (comma-separated)</label>
              <input
                value={contactForm.tags}
                onChange={e => setContactForm(f => ({ ...f, tags: e.target.value }))}
                placeholder="e.g. vip, newsletter"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Notes</label>
              <textarea
                rows={2}
                value={contactForm.notes}
                onChange={e => setContactForm(f => ({ ...f, notes: e.target.value }))}
                placeholder="Helpful context about this contact..."
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <button type="submit" className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold">
              {editingContactId ? 'Update Contact' : 'Save Contact'}
            </button>
          </form>
        </div>
      )}

      {/* CSV/Excel Import Wizard Modal */}
      {showImportModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Import contacts modal">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-4xl max-h-[92vh] overflow-y-auto p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <span className="font-bold text-sm text-slate-900">Import Contacts from Excel or CSV</span>
                <p className="text-[11px] text-slate-500">Supports .xlsx, .xls, and .csv files. Preview extracted contacts before importing.</p>
              </div>
              <button
                type="button"
                aria-label="Close import modal"
                onClick={() => {
                  setShowImportModal(false);
                  setImportError(null);
                  setBatchImportFiles([]);
                  setBatchImportSummary(null);
                }}
                className="text-slate-400 hover:text-slate-700 p-1"
              >
                ✕
              </button>
            </div>

            <MultiFileUploader
              ariaLabel="Upload spreadsheet file"
              accept=".xlsx,.xls,.csv"
              allowedExtensions={['.xlsx', '.xls', '.csv']}
              unsupportedTypeLabel="Unsupported file format"
              maxFiles={10}
              maxFileSizeBytes={20 * 1024 * 1024}
              maxTotalSizeBytes={100 * 1024 * 1024}
              externalBusy={importing}
              externalProgress={batchImportProgress}
              hint={
                selectedImportFileName && batchImportFiles.length <= 1
                  ? `Selected: ${selectedImportFileName} — add another file for multi-sheet batch import`
                  : 'Select 1 file (.xlsx, .xls, .csv) for column-mapped preview, or up to 10 files for batch import'
              }
              onFilesChange={(validFiles) => {
                setBatchImportFiles(validFiles);
                setBatchImportSummary(null);
                if (validFiles.length === 1) {
                  void handleInspectSheet(validFiles[0]);
                } else {
                  setInspectData(null);
                  setImportError(null);
                  setSelectedImportFileName(
                    validFiles.length > 1 ? `${validFiles.length} spreadsheets selected` : ''
                  );
                }
              }}
            />

            {batchImportFiles.length > 1 && (
              <div className="p-3.5 rounded-xl border border-indigo-200 bg-indigo-50/60 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-indigo-950">
                      Batch Import Ready — {batchImportFiles.length} spreadsheets
                    </div>
                    <p className="text-[11px] text-indigo-800">
                      Each spreadsheet is parsed and validated independently with automatic email/name/phone/company header detection.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleBatchContactsImport}
                    disabled={importing}
                    className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-50"
                  >
                    {importing ? 'Importing Batch...' : `Import ${batchImportFiles.length} Spreadsheets`}
                  </button>
                </div>

                {batchImportSummary?.fileResults && (
                  <div className="space-y-1.5 text-[11px]">
                    {batchImportSummary.fileResults.map((r: any, idx: number) => (
                      <div key={idx} className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-white border border-slate-200">
                        <span className="font-medium text-slate-800 truncate">{r.fileName}</span>
                        {!r.success || r.error ? (
                          <span className="text-rose-600">{r.error || 'Failed'}</span>
                        ) : (
                          <span className="text-emerald-700 font-semibold">
                            +{r.created || 0} new, {r.updated || 0} updated ({r.skipped || 0} skipped)
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {importError && (
              <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{importError}</span>
              </div>
            )}

            {inspectData && importPreview && (
              <div className="space-y-4">
                {/* Summary Counts */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-bold text-slate-800">
                    Preview — {inspectData.sheetName || 'Sheet1'}
                    {inspectData.sheetNames && inspectData.sheetNames.length > 1 && (
                      <span className="ml-2 text-[11px] font-normal text-slate-500">
                        (First worksheet of {inspectData.sheetNames.length})
                      </span>
                    )}
                  </div>
                  {Number(inspectData.emptyRowsSkipped || 0) > 0 && (
                    <span className="text-[11px] text-slate-500">
                      {inspectData.emptyRowsSkipped} blank row(s) skipped
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <div className="text-[11px] text-slate-500">Total rows detected</div>
                    <div className="text-lg font-bold text-slate-900">{importPreview.totalRows}</div>
                  </div>
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
                    <div className="text-[11px] text-emerald-700">Valid contacts</div>
                    <div className="text-lg font-bold text-emerald-800">{importPreview.validCount}</div>
                  </div>
                  <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3">
                    <div className="text-[11px] text-rose-700">Invalid rows</div>
                    <div className="text-lg font-bold text-rose-800">{importPreview.invalidCount}</div>
                  </div>
                  <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3">
                    <div className="text-[11px] text-amber-800">Duplicate contacts</div>
                    <div className="text-lg font-bold text-amber-900">{importPreview.duplicateCount}</div>
                  </div>
                </div>

                {/* Intelligent Column Mapping */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 space-y-2.5">
                  <div className="font-bold text-slate-800">Column Mapping</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    {([
                      { key: 'email', label: 'Email *' },
                      { key: 'name', label: 'Name' },
                      { key: 'phone', label: 'Phone' },
                      { key: 'company', label: 'Company' },
                      { key: 'job_title', label: 'Designation' },
                      { key: 'website', label: 'Website' },
                      { key: 'tags', label: 'Tags' }
                    ] as const).map(field => (
                      <div key={field.key}>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-0.5">{field.label}</label>
                        <select
                          aria-label={`Map ${field.label}`}
                          value={colMap[field.key] || ''}
                          onChange={e => setColMap(m => ({ ...m, [field.key]: e.target.value }))}
                          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white"
                        >
                          <option value="">-- Skip --</option>
                          {(inspectData.headers || []).map((h: string) => <option key={h} value={h}>{h}</option>)}
                        </select>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Extracted Contact Preview Table */}
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                    <span className="font-bold text-slate-800">Extracted Contacts Preview</span>
                    {importPreview.rows.length > 100 && (
                      <span className="text-[11px] text-slate-500">Showing first 100 of {importPreview.rows.length} rows</span>
                    )}
                  </div>
                  <div className="max-h-60 overflow-auto">
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase sticky top-0">
                        <tr>
                          <th className="py-2 px-2.5">#</th>
                          <th className="py-2 px-2.5">Name</th>
                          <th className="py-2 px-2.5">Email</th>
                          <th className="py-2 px-2.5">Phone</th>
                          <th className="py-2 px-2.5">Company</th>
                          <th className="py-2 px-2.5">Designation</th>
                          <th className="py-2 px-2.5">Website</th>
                          <th className="py-2 px-2.5">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {importPreview.rows.slice(0, 100).map((row) => (
                          <tr key={row.rowNumber} className={row.status === 'invalid' ? 'bg-rose-50/40' : row.status === 'duplicate' ? 'bg-amber-50/40' : ''}>
                            <td className="py-1.5 px-2.5 text-slate-400">{row.rowNumber}</td>
                            <td className="py-1.5 px-2.5 font-semibold text-slate-800">{row.name || '—'}</td>
                            <td className="py-1.5 px-2.5 font-mono text-slate-700">{row.email || '—'}</td>
                            <td className="py-1.5 px-2.5 text-slate-600">{row.phone || '—'}</td>
                            <td className="py-1.5 px-2.5 text-slate-600">{row.company || '—'}</td>
                            <td className="py-1.5 px-2.5 text-slate-600">{row.job_title || '—'}</td>
                            <td className="py-1.5 px-2.5 text-slate-600 truncate max-w-[140px]">{row.website || '—'}</td>
                            <td className="py-1.5 px-2.5">
                              <span
                                title={row.statusReason}
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                  row.status === 'valid'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : row.status === 'duplicate'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-rose-100 text-rose-800'
                                }`}
                              >
                                {row.status === 'valid' ? (row.alreadyExists ? 'Update' : 'Valid') : row.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* List, Tags & Confirm Import */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <select value={importListId} onChange={e => setImportListId(e.target.value)} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                    <option value="">-- Add to List (optional) --</option>
                    {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                  <input value={importTags} onChange={e => setImportTags(e.target.value)} placeholder="Extra tags (comma separated)" className="px-3 py-2 rounded-xl border border-slate-200" />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                  <span className="text-[11px] text-slate-600">
                    <strong>{importPreview.validCount}</strong> contact(s) will be imported
                    {importPreview.duplicateCount > 0 ? ` (${importPreview.duplicateCount} duplicate row(s) merged)` : ''}
                    {importPreview.invalidCount > 0 ? `, ${importPreview.invalidCount} invalid row(s) skipped` : ''}.
                  </span>
                  <button
                    type="button"
                    onClick={handleConfirmImport}
                    disabled={importing || !colMap.email || importPreview.validCount === 0}
                    className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold disabled:opacity-50"
                  >
                    {importing ? 'Importing...' : `Import ${importPreview.validCount} Contact(s)`}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Segment Builder Modal */}
      {showSegmentModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">Create Smart Segment</span>
              <button type="button" onClick={() => setShowSegmentModal(false)}>✕</button>
            </div>
            <input value={segForm.name} onChange={e => setSegForm(f => ({ ...f, name: e.target.value }))} placeholder="Segment Name *" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <div className="grid grid-cols-2 gap-2">
              <select value={segForm.lead_status} onChange={e => setSegForm(f => ({ ...f, lead_status: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                <option value="all">Any Lead Status</option>
                {LEAD_STATUS_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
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
              <input type="number" value={segForm.min_score} onChange={e => setSegForm(f => ({ ...f, min_score: e.target.value }))} placeholder="Min Score (e.g. 50)" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <button
              type="button"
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
                onNotify('ok', 'Smart segment created.');
                onRefresh();
              }}
              className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold"
            >
              Save Segment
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

      {/* Bulk Change Lead Status Modal */}
      {bulkStatusModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-sm p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">Change Lead Status ({selectedContactIds.size} selected)</span>
              <button type="button" onClick={() => setBulkStatusModalOpen(false)} aria-label="Close">✕</button>
            </div>
            <div className="space-y-1.5">
              <label className="text-[11px] font-bold text-slate-600">New Lead Status</label>
              <select
                aria-label="Bulk lead status value"
                value={bulkLeadStatus}
                onChange={e => setBulkLeadStatus(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                {LEAD_STATUS_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBulkStatusModalOpen(false)}
                className="px-3.5 py-2 rounded-xl border border-slate-200 font-semibold text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={handleConfirmBulkStatusChange}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold disabled:opacity-50"
              >
                {bulkBusy ? 'Updating...' : 'Apply Status'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Add/Remove List Modal */}
      {bulkListModalAction && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-sm p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">
                {bulkListModalAction === 'add' ? 'Add to List' : 'Remove from List'} ({selectedContactIds.size} selected)
              </span>
              <button type="button" onClick={() => setBulkListModalAction(null)} aria-label="Close">✕</button>
            </div>
            {lists.length === 0 ? (
              <div className="space-y-3">
                <p className="text-slate-600">No contact lists exist yet. Create a list first in the Lists tab.</p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setBulkListModalAction(null);
                      setSubView('lists');
                    }}
                    className="px-4 py-2 rounded-xl bg-indigo-600 text-white font-bold"
                  >
                    Go to Lists
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold text-slate-600">Select Contact List</label>
                  <select
                    aria-label="Target contact list"
                    value={bulkTargetListId}
                    onChange={e => setBulkTargetListId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                  >
                    {lists.map(l => (
                      <option key={l.id} value={l.id}>{l.name} ({l.member_count || 0})</option>
                    ))}
                  </select>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setBulkListModalAction(null)}
                    className="px-3.5 py-2 rounded-xl border border-slate-200 font-semibold text-slate-600 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy || !bulkTargetListId}
                    onClick={handleConfirmBulkListAction}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold disabled:opacity-50"
                  >
                    {bulkBusy ? 'Saving...' : bulkListModalAction === 'add' ? 'Add to List' : 'Remove from List'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel || 'Delete'}
        tone="danger"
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
