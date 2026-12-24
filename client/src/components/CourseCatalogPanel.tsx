import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  FileUp,
  GraduationCap,
  Link2,
  LoaderCircle,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import { api } from '../api';
import type { KnowledgeSource } from '../knowledgeTypes';
import type {
  CatalogCourse,
  CourseCatalog,
  CourseCategory,
  KnowledgeLink
} from '../courseCatalogTypes';

type Notice = { type: 'success' | 'error'; text: string };

const inputClass = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100';
const smallBtn = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const primaryBtn = 'inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50';
const LINK_PLATFORMS = [
  { id: 'youtube', label: 'YouTube comments' },
  { id: 'instagram', label: 'Instagram comments' },
  { id: 'facebook', label: 'Facebook comments' },
  { id: 'telegram', label: 'Telegram bots' }
];

type CourseDraft = {
  id?: string;
  categoryId: string;
  name: string;
  durationText: string;
  feeText: string;
  pageUrl: string;
  description: string;
  knowledgeSourceId: string;
};

type LinkDraft = {
  id?: string;
  title: string;
  url: string;
  purpose: string;
  shareWhen: string;
  keywords: string;
  platforms: string[];
  categoryId: string;
  courseId: string;
  isActive: boolean;
};

const emptyLink = (): LinkDraft => ({
  title: '', url: '', purpose: '', shareWhen: '', keywords: '', platforms: [], categoryId: '', courseId: '', isActive: true
});

export function CourseCatalogPanel({ onDocumentsChanged }: { onDocumentsChanged?: () => void }) {
  const [catalog, setCatalog] = useState<CourseCatalog | null>(null);
  const [sources, setSources] = useState<KnowledgeSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [newCategory, setNewCategory] = useState({ name: '', emoji: '' });
  const [editingCategory, setEditingCategory] = useState<{ id: string; name: string; emoji: string; description: string } | null>(null);
  const [courseDraft, setCourseDraft] = useState<CourseDraft | null>(null);
  const [linkDraft, setLinkDraft] = useState<LinkDraft | null>(null);
  const [previewText, setPreviewText] = useState('');
  const [previewPlatform, setPreviewPlatform] = useState<'comments' | 'telegram'>('comments');
  const [previewResult, setPreviewResult] = useState<KnowledgeLink[] | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const uploadCategoryRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [cat, src] = await Promise.all([
        api.getCourseCatalog(),
        api.getKnowledgeSources({ limit: 100, offset: 0 }).catch(() => null)
      ]);
      setCatalog(cat);
      if (src) setSources(src.sources || []);
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not load the course catalog.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (key: string, action: () => Promise<string | void>) => {
    setBusy(key);
    setNotice(null);
    try {
      const message = await action();
      await load();
      if (message) setNotice({ type: 'success', text: message });
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Something went wrong.' });
    } finally {
      setBusy(null);
    }
  }, [load]);

  const categoryBySource = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of catalog?.sourceCategories || []) map.set(row.source_id, row.category_id);
    return map;
  }, [catalog]);

  const categories = catalog?.categories || [];
  const courses = catalog?.courses || [];
  const links = catalog?.links || [];
  const categoryName = (id: string | null) => categories.find((c) => c.id === id)?.name || '';

  const handleUploadClick = (categoryId: string) => {
    uploadCategoryRef.current = categoryId;
    uploadRef.current?.click();
  };

  const handleFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    const categoryId = uploadCategoryRef.current;
    if (!files.length || !categoryId) return;
    await run(`upload:${categoryId}`, async () => {
      const batch = await api.uploadKnowledgeDocuments(files, { categoryId });
      onDocumentsChanged?.();
      const extra = (batch as unknown as { categoryError?: string }).categoryError;
      if (extra) throw new Error(extra);
      return `Uploaded ${files.length} document${files.length === 1 ? '' : 's'} to ${categoryName(categoryId)}. They appear in the Telegram menu once processing finishes.`;
    });
  };

  const saveCourse = async () => {
    if (!courseDraft) return;
    const payload = {
      categoryId: courseDraft.categoryId,
      name: courseDraft.name,
      durationText: courseDraft.durationText || null,
      feeText: courseDraft.feeText || null,
      pageUrl: courseDraft.pageUrl || null,
      description: courseDraft.description || null,
      knowledgeSourceId: courseDraft.knowledgeSourceId || null
    };
    await run('course-save', async () => {
      if (courseDraft.id) await api.updateCatalogCourse(courseDraft.id, payload);
      else await api.createCatalogCourse(payload);
      setCourseDraft(null);
      return 'Course saved.';
    });
  };

  const saveLink = async () => {
    if (!linkDraft) return;
    const payload = {
      title: linkDraft.title,
      url: linkDraft.url,
      purpose: linkDraft.purpose || null,
      shareWhen: linkDraft.shareWhen || null,
      keywords: linkDraft.keywords.split(',').map((k) => k.trim()).filter(Boolean),
      platforms: linkDraft.platforms.length ? linkDraft.platforms : null,
      categoryId: linkDraft.categoryId || null,
      courseId: linkDraft.courseId || null,
      isActive: linkDraft.isActive
    };
    await run('link-save', async () => {
      if (linkDraft.id) await api.updateKnowledgeLink(linkDraft.id, payload);
      else await api.createKnowledgeLink(payload);
      setLinkDraft(null);
      return 'Link saved.';
    });
  };

  const editLink = (l: KnowledgeLink) => setLinkDraft({
    id: l.id,
    title: l.title,
    url: l.url,
    purpose: l.purpose || '',
    shareWhen: l.share_when || '',
    keywords: (l.keywords || []).join(', '),
    platforms: l.platforms || [],
    categoryId: l.category_id || '',
    courseId: l.course_id || '',
    isActive: l.is_active
  });

  if (loading) {
    return (
      <section className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-500 shadow-sm">
        <LoaderCircle className="mr-2 inline h-4 w-4 animate-spin" aria-hidden="true" /> Loading course categories…
      </section>
    );
  }

  const readySources = sources.filter((s) => s.is_active);

  return (
    <section aria-label="Course categories" className="space-y-6">
      <input
        ref={uploadRef}
        type="file"
        multiple
        accept=".pdf,.docx,.txt,.md,.markdown"
        className="hidden"
        data-testid="category-upload-input"
        onChange={handleFiles}
      />

      {notice && (
        <div role={notice.type === 'error' ? 'alert' : 'status'} className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${notice.type === 'error' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
          <span>{notice.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)}><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-col gap-3 border-b border-slate-100 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <GraduationCap className="h-5 w-5 text-indigo-600" aria-hidden="true" /> Main courses
            </h2>
            <p className="mt-1 max-w-2xl text-xs text-slate-500">
              These categories are the Telegram bots' main menu (shared by every bot). Upload each category's course PDFs here; each PDF becomes a course button under its category.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {categories.length === 0 && (
              <button type="button" className={primaryBtn} disabled={!!busy} onClick={() => run('defaults', async () => {
                const r = await api.addDefaultCourseCategories();
                return `Added ${r.created} main course categories.`;
              })}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add the 12 main courses
              </button>
            )}
            <button type="button" className={smallBtn} disabled={!!busy || categories.length === 0} onClick={() => run('auto', async () => {
              const r = await api.autoFileDocuments();
              return `Filed ${r.tagged} document${r.tagged === 1 ? '' : 's'} by file name; ${r.untouched} left for you to file.`;
            })}>
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" /> Auto-file documents by name
            </button>
            <button type="button" className={smallBtn} disabled={!!busy || categories.length === 0} onClick={() => {
              if (!window.confirm('Add the course list from virajetechcontent.netlify.app (name, 25 hours, fee on request, course page) under each category? Existing courses are kept.')) return;
              void run('import', async () => {
                const r = await api.importSiteCourses();
                return `Imported ${r.created} courses from the website (${r.skipped} already listed, ${r.linkedBrochures} matched to brochures).`;
              });
            }}>
              Import courses from website
            </button>
          </div>
        </div>

        <ul className="divide-y divide-slate-100">
          {categories.map((cat: CourseCategory) => {
            const isOpen = expanded === cat.id;
            const docs = readySources.filter((s) => categoryBySource.get(s.id) === cat.id);
            const otherDocs = readySources.filter((s) => categoryBySource.get(s.id) !== cat.id);
            const catCourses = courses.filter((k) => k.category_id === cat.id);
            return (
              <li key={cat.id} data-testid={`category-${cat.slug}`}>
                <div className="flex items-center gap-3 px-5 py-3 sm:px-6">
                  <button
                    type="button"
                    className="flex flex-1 items-center gap-2 text-left"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded(isOpen ? null : cat.id)}
                  >
                    {isOpen ? <ChevronDown className="h-4 w-4 text-slate-400" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 text-slate-400" aria-hidden="true" />}
                    <span className="text-sm font-semibold text-slate-800">{cat.emoji ? `${cat.emoji} ` : ''}{cat.name}</span>
                    {!cat.is_active && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-500">Hidden</span>}
                    <span className="text-xs text-slate-500">
                      {cat.document_count} PDF{cat.document_count === 1 ? '' : 's'}{cat.course_count ? ` · ${cat.course_count} listed course${cat.course_count === 1 ? '' : 's'}` : ''}
                    </span>
                  </button>
                  <button type="button" className={primaryBtn} disabled={!!busy} onClick={() => handleUploadClick(cat.id)} aria-label={`Upload PDFs to ${cat.name}`}>
                    {busy === `upload:${cat.id}` ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <FileUp className="h-3.5 w-3.5" aria-hidden="true" />} Upload PDFs
                  </button>
                </div>

                {isOpen && (
                  <div className="space-y-4 bg-slate-50/60 px-5 pb-5 pt-1 sm:px-6">
                    {editingCategory?.id === cat.id ? (
                      <div className="grid gap-2 sm:grid-cols-[80px_1fr]">
                        <input className={inputClass} aria-label="Emoji" value={editingCategory.emoji} onChange={(e) => setEditingCategory({ ...editingCategory, emoji: e.target.value })} />
                        <input className={inputClass} aria-label="Category name" value={editingCategory.name} onChange={(e) => setEditingCategory({ ...editingCategory, name: e.target.value })} />
                        <textarea className={`${inputClass} sm:col-span-2`} rows={2} placeholder="Short intro shown in Telegram (optional)" value={editingCategory.description} onChange={(e) => setEditingCategory({ ...editingCategory, description: e.target.value })} />
                        <div className="flex gap-2 sm:col-span-2">
                          <button type="button" className={primaryBtn} disabled={!!busy} onClick={() => run('cat-save', async () => {
                            await api.updateCourseCategory(cat.id, { name: editingCategory.name, emoji: editingCategory.emoji || null, description: editingCategory.description || null });
                            setEditingCategory(null);
                            return 'Category saved.';
                          })}>Save</button>
                          <button type="button" className={smallBtn} onClick={() => setEditingCategory(null)}>Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={smallBtn} onClick={() => setEditingCategory({ id: cat.id, name: cat.name, emoji: cat.emoji || '', description: cat.description || '' })}>
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit
                        </button>
                        <button type="button" className={smallBtn} disabled={!!busy} onClick={() => run('cat-toggle', async () => {
                          await api.updateCourseCategory(cat.id, { isActive: !cat.is_active });
                          return cat.is_active ? `${cat.name} is hidden from the Telegram menu.` : `${cat.name} is shown in the Telegram menu.`;
                        })}>{cat.is_active ? 'Hide from menu' : 'Show in menu'}</button>
                        <button type="button" className={smallBtn} disabled={!!busy} onClick={() => run('cat-move-up', async () => {
                          await api.updateCourseCategory(cat.id, { sortOrder: cat.sort_order - 15 });
                        })}>Move up</button>
                        <button type="button" className={`${smallBtn} text-rose-700`} disabled={!!busy} onClick={() => {
                          if (!window.confirm(`Delete the category "${cat.name}"? Its PDFs stay in the Knowledge Hub; only the category is removed.`)) return;
                          void run('cat-delete', async () => {
                            await api.deleteCourseCategory(cat.id);
                            return 'Category deleted.';
                          });
                        }}>
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Delete
                        </button>
                      </div>
                    )}

                    <div>
                      <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Course PDFs</h3>
                      {docs.length === 0 && <p className="mt-1 text-xs text-slate-500">No PDFs yet. Use "Upload PDFs", or file an existing document below.</p>}
                      <ul className="mt-2 space-y-1">
                        {docs.map((d) => (
                          <li key={d.id} className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-sm ring-1 ring-slate-100">
                            <span className="flex min-w-0 items-center gap-2">
                              <FileText className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                              <span className="truncate">{d.source_name}</span>
                              <span className="text-[11px] text-slate-500">{d.display_status}</span>
                            </span>
                            <button type="button" className="text-xs font-semibold text-slate-500 hover:text-rose-700" disabled={!!busy} onClick={() => run('untag', async () => {
                              await api.setDocumentCategory([d.id], null);
                              return `Removed ${d.source_name} from ${cat.name}. The document stays in the Knowledge Hub.`;
                            })}>Remove from category</button>
                          </li>
                        ))}
                      </ul>
                      {otherDocs.length > 0 && (
                        <label className="mt-2 block text-xs text-slate-600">
                          File an existing document here:{' '}
                          <select
                            className="ml-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                            value=""
                            onChange={(e) => {
                              const id = e.target.value;
                              if (!id) return;
                              void run('tag', async () => {
                                await api.setDocumentCategory([id], cat.id);
                                return `Filed under ${cat.name}.`;
                              });
                            }}
                          >
                            <option value="">Choose a document…</option>
                            {otherDocs.map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.source_name}{categoryBySource.get(d.id) ? ` (now in ${categoryName(categoryBySource.get(d.id) || null)})` : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>

                    <div>
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Listed courses (optional)</h3>
                        <button type="button" className={smallBtn} onClick={() => setCourseDraft({ categoryId: cat.id, name: '', durationText: '25 Hours · Online', feeText: 'On request', pageUrl: '', description: '', knowledgeSourceId: '' })}>
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add course
                        </button>
                      </div>
                      <ul className="mt-2 space-y-1">
                        {catCourses.map((k: CatalogCourse) => (
                          <li key={k.id} className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-sm ring-1 ring-slate-100">
                            <span className="min-w-0">
                              <span className="font-medium text-slate-800">{k.name}</span>
                              <span className="ml-2 text-xs text-slate-500">{[k.duration_text, k.fee_text ? `Fee: ${k.fee_text}` : null, k.knowledge_source_name ? `Brochure: ${k.knowledge_source_name}` : null].filter(Boolean).join(' · ')}</span>
                            </span>
                            <span className="flex shrink-0 gap-2">
                              <button type="button" className="text-xs font-semibold text-indigo-600" onClick={() => setCourseDraft({
                                id: k.id, categoryId: k.category_id, name: k.name, durationText: k.duration_text || '', feeText: k.fee_text || '',
                                pageUrl: k.page_url || '', description: k.description || '', knowledgeSourceId: k.knowledge_source_id || ''
                              })}>Edit</button>
                              <button type="button" className="text-xs font-semibold text-slate-500 hover:text-rose-700" disabled={!!busy} onClick={() => {
                                if (!window.confirm(`Delete the listed course "${k.name}"?`)) return;
                                void run('course-delete', async () => { await api.deleteCatalogCourse(k.id); return 'Course deleted.'; });
                              }}>Delete</button>
                            </span>
                          </li>
                        ))}
                      </ul>
                      {courseDraft && courseDraft.categoryId === cat.id && (
                        <div className="mt-3 grid gap-2 rounded-xl bg-white p-3 ring-1 ring-slate-200 sm:grid-cols-2">
                          <input className={`${inputClass} sm:col-span-2`} placeholder="Course name" aria-label="Course name" value={courseDraft.name} onChange={(e) => setCourseDraft({ ...courseDraft, name: e.target.value })} />
                          <input className={inputClass} placeholder="Duration, e.g. 25 Hours · Online" aria-label="Duration" value={courseDraft.durationText} onChange={(e) => setCourseDraft({ ...courseDraft, durationText: e.target.value })} />
                          <input className={inputClass} placeholder="Fee, e.g. On request" aria-label="Fee" value={courseDraft.feeText} onChange={(e) => setCourseDraft({ ...courseDraft, feeText: e.target.value })} />
                          <input className={`${inputClass} sm:col-span-2`} placeholder="Course page link (https://…)" aria-label="Course page link" value={courseDraft.pageUrl} onChange={(e) => setCourseDraft({ ...courseDraft, pageUrl: e.target.value })} />
                          <textarea className={`${inputClass} sm:col-span-2`} rows={2} placeholder="Short description (optional)" value={courseDraft.description} onChange={(e) => setCourseDraft({ ...courseDraft, description: e.target.value })} />
                          <select className={`${inputClass} sm:col-span-2`} aria-label="Brochure PDF" value={courseDraft.knowledgeSourceId} onChange={(e) => setCourseDraft({ ...courseDraft, knowledgeSourceId: e.target.value })}>
                            <option value="">No brochure PDF</option>
                            {readySources.map((s) => <option key={s.id} value={s.id}>{s.source_name}</option>)}
                          </select>
                          <div className="flex gap-2 sm:col-span-2">
                            <button type="button" className={primaryBtn} disabled={!!busy || !courseDraft.name.trim()} onClick={() => void saveCourse()}>Save course</button>
                            <button type="button" className={smallBtn} onClick={() => setCourseDraft(null)}>Cancel</button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        <div className="flex flex-col gap-2 border-t border-slate-100 p-5 sm:flex-row sm:items-center sm:p-6">
          <input className={`${inputClass} sm:w-20`} placeholder="Emoji" aria-label="New category emoji" value={newCategory.emoji} onChange={(e) => setNewCategory({ ...newCategory, emoji: e.target.value })} />
          <input className={inputClass} placeholder="New category name" aria-label="New category name" value={newCategory.name} onChange={(e) => setNewCategory({ ...newCategory, name: e.target.value })} />
          <button type="button" className={primaryBtn} disabled={!!busy || !newCategory.name.trim()} onClick={() => run('cat-create', async () => {
            await api.createCourseCategory({ name: newCategory.name, emoji: newCategory.emoji || null });
            setNewCategory({ name: '', emoji: '' });
            return 'Category added.';
          })}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add category
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-col gap-3 border-b border-slate-100 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Link2 className="h-5 w-5 text-indigo-600" aria-hidden="true" /> Links
            </h2>
            <p className="mt-1 max-w-2xl text-xs text-slate-500">
              Links the YouTube comment agent and the Telegram bots may share. They pick a link when a message matches its keywords, title or "when to share" note, and never share a URL that isn't listed here or in your knowledge.
            </p>
          </div>
          <button type="button" className={primaryBtn} onClick={() => setLinkDraft(emptyLink())}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add link
          </button>
        </div>

        {linkDraft && (
          <div className="grid gap-2 border-b border-slate-100 bg-slate-50/60 p-5 sm:grid-cols-2 sm:p-6">
            <input className={inputClass} placeholder="Title, e.g. Free demo class registration" aria-label="Link title" value={linkDraft.title} onChange={(e) => setLinkDraft({ ...linkDraft, title: e.target.value })} />
            <input className={inputClass} placeholder="https://…" aria-label="Link URL" value={linkDraft.url} onChange={(e) => setLinkDraft({ ...linkDraft, url: e.target.value })} />
            <textarea className={inputClass} rows={2} placeholder="Purpose: what this link is for" aria-label="Purpose" value={linkDraft.purpose} onChange={(e) => setLinkDraft({ ...linkDraft, purpose: e.target.value })} />
            <textarea className={inputClass} rows={2} placeholder="When to share: e.g. someone asks how to join a demo or register" aria-label="When to share" value={linkDraft.shareWhen} onChange={(e) => setLinkDraft({ ...linkDraft, shareWhen: e.target.value })} />
            <input className={`${inputClass} sm:col-span-2`} placeholder="Keywords, comma separated: demo, register, join, enroll" aria-label="Keywords" value={linkDraft.keywords} onChange={(e) => setLinkDraft({ ...linkDraft, keywords: e.target.value })} />
            <select className={inputClass} aria-label="Link category" value={linkDraft.categoryId} onChange={(e) => setLinkDraft({ ...linkDraft, categoryId: e.target.value, courseId: '' })}>
              <option value="">Any course category</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select className={inputClass} aria-label="Link course" value={linkDraft.courseId} onChange={(e) => setLinkDraft({ ...linkDraft, courseId: e.target.value })}>
              <option value="">Not tied to one listed course</option>
              {courses.filter((k) => !linkDraft.categoryId || k.category_id === linkDraft.categoryId).map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
            </select>
            <fieldset className="flex flex-wrap items-center gap-3 text-xs text-slate-700 sm:col-span-2">
              <legend className="sr-only">Where this link may be shared</legend>
              <span className="font-semibold">Share in:</span>
              {LINK_PLATFORMS.map((p) => (
                <label key={p.id} className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={linkDraft.platforms.includes(p.id)}
                    onChange={(e) => setLinkDraft({
                      ...linkDraft,
                      platforms: e.target.checked ? [...linkDraft.platforms, p.id] : linkDraft.platforms.filter((x) => x !== p.id)
                    })}
                  />
                  {p.label}
                </label>
              ))}
              <span className="text-slate-500">(none ticked = everywhere)</span>
              <label className="ml-auto inline-flex items-center gap-1.5">
                <input type="checkbox" checked={linkDraft.isActive} onChange={(e) => setLinkDraft({ ...linkDraft, isActive: e.target.checked })} /> Active
              </label>
            </fieldset>
            <div className="flex gap-2 sm:col-span-2">
              <button type="button" className={primaryBtn} disabled={!!busy || !linkDraft.title.trim() || !linkDraft.url.trim()} onClick={() => void saveLink()}>Save link</button>
              <button type="button" className={smallBtn} onClick={() => setLinkDraft(null)}>Cancel</button>
            </div>
          </div>
        )}

        {links.length === 0 && !linkDraft && (
          <p className="p-5 text-sm text-slate-500 sm:p-6">No links yet. Add your website, enrolment form, demo booking or WhatsApp group link.</p>
        )}
        <ul className="divide-y divide-slate-100">
          {links.map((l) => (
            <li key={l.id} className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-6">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-800">
                  {l.title} {!l.is_active && <span className="ml-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] uppercase text-slate-500">Off</span>}
                </p>
                <a href={l.url} target="_blank" rel="noreferrer" className="block truncate text-xs text-indigo-600 hover:underline">{l.url}</a>
                <p className="mt-0.5 text-xs text-slate-500">
                  {[l.share_when ? `Share when: ${l.share_when}` : null, l.keywords?.length ? `Keywords: ${l.keywords.join(', ')}` : null, l.course_name || l.category_name || null, l.platforms?.length ? `Only: ${l.platforms.join(', ')}` : 'All platforms'].filter(Boolean).join(' · ')}
                </p>
              </div>
              <span className="flex shrink-0 gap-3">
                <button type="button" className="text-xs font-semibold text-indigo-600" onClick={() => editLink(l)}>Edit</button>
                <button type="button" className="text-xs font-semibold text-slate-500 hover:text-rose-700" disabled={!!busy} onClick={() => {
                  if (!window.confirm(`Delete the link "${l.title}"?`)) return;
                  void run('link-delete', async () => { await api.deleteKnowledgeLink(l.id); return 'Link deleted.'; });
                }}>Delete</button>
              </span>
            </li>
          ))}
        </ul>

        {links.length > 0 && (
          <form
            className="flex flex-col gap-2 border-t border-slate-100 p-5 sm:flex-row sm:items-center sm:p-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (!previewText.trim()) return;
              setBusy('preview');
              api.previewKnowledgeLinks(previewText, previewPlatform)
                .then((r) => setPreviewResult(r.links))
                .catch((error) => setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Preview failed.' }))
                .finally(() => setBusy(null));
            }}
          >
            <input className={inputClass} placeholder='Test a question, e.g. "send me the AWS demo link"' aria-label="Test question" value={previewText} onChange={(e) => setPreviewText(e.target.value)} />
            <select className="rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs" aria-label="Test platform" value={previewPlatform} onChange={(e) => setPreviewPlatform(e.target.value as 'comments' | 'telegram')}>
              <option value="comments">YouTube comment</option>
              <option value="telegram">Telegram</option>
            </select>
            <button type="submit" className={smallBtn} disabled={busy === 'preview'}>Which link?</button>
          </form>
        )}
        {previewResult && (
          <p role="status" className="px-5 pb-5 text-xs text-slate-600 sm:px-6">
            {previewResult.length === 0 ? 'No link matches that question.' : `Would offer: ${previewResult.map((l) => l.title).join(', ')}`}
          </p>
        )}
      </div>
    </section>
  );
}

export default CourseCatalogPanel;
