/**
 * Course catalog (main course categories, optional catalog courses, category-tagged
 * Knowledge Hub documents) and Knowledge Hub links.
 *
 * One shared catalog per workspace: every Telegram bot shows the same categories,
 * and the YouTube comment agent and Telegram bots share the same links.
 */
const { query, queryOne, execute } = require('../../db');
const { SITE_BASE_URL, SITE_COURSES } = require('./siteCatalogSeed');

// The user's main course list (2026-12-15), in this order.
const DEFAULT_MAIN_CATEGORIES = [
  { slug: 'aws', name: 'AWS', emoji: '☁️', match: ['aws', 'amazonwebservices'] },
  { slug: 'gcp', name: 'GCP', emoji: '🌐', match: ['gcp', 'googlecloud'] },
  { slug: 'azure', name: 'Azure', emoji: '🔷', match: ['azure'] },
  { slug: 'devops', name: 'DevOps', emoji: '⚙️', match: ['devops', 'multicloud', 'docker', 'kubernetes', 'terraform'] },
  { slug: 'app-development', name: 'App Development', emoji: '📱', match: ['appdevelopment', 'android', 'ios', 'flutter'] },
  { slug: 'java', name: 'Java', emoji: '☕', match: ['java', 'springboot'] },
  { slug: 'python', name: 'Python', emoji: '🐍', match: ['python', 'django'] },
  { slug: 'full-stack', name: 'Full Stack', emoji: '🧩', match: ['fullstack', 'mern', 'mean', 'reactjs', 'angular', 'nodejs'] },
  { slug: 'generative-ai', name: 'Generative AI', emoji: '🤖', match: ['generativeai', 'genai', 'llm', 'agenticai'] },
  { slug: 'digital-marketing', name: 'Digital Marketing', emoji: '📣', match: ['digitalmarketing', 'digitalmedia', 'seo', 'socialmedia'] },
  { slug: 'prompt-engineering', name: 'Prompt Engineering', emoji: '✍️', match: ['promptengineering', 'prompt'] },
  { slug: 'mlops', name: 'MLOps', emoji: '🔁', match: ['mlops'] }
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK_PLATFORMS = ['youtube', 'instagram', 'facebook', 'telegram', 'whatsapp', 'email'];
const COMMENT_PLATFORMS = ['youtube', 'instagram', 'facebook'];

function catalogError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function isUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

function requireUuid(value, field) {
  const v = String(value || '').trim();
  if (!isUuid(v)) throw catalogError('INVALID_ID', `${field} is not valid.`);
  return v;
}

function cleanText(value, max, { required = false, field = 'value' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw catalogError('INVALID_INPUT', `${field} is required.`);
    return null;
  }
  const v = String(value).replace(/\s+/g, ' ').trim();
  if (!v) {
    if (required) throw catalogError('INVALID_INPUT', `${field} is required.`);
    return null;
  }
  if (v.length > max) throw catalogError('INVALID_INPUT', `${field} must be ${max} characters or fewer.`);
  return v;
}

function cleanMultiline(value, max, field) {
  if (value === undefined || value === null) return null;
  const v = String(value).replace(/\r\n/g, '\n').trim();
  if (!v) return null;
  if (v.length > max) throw catalogError('INVALID_INPUT', `${field} must be ${max} characters or fewer.`);
  return v;
}

function cleanUrl(value, { required = false, field = 'url' } = {}) {
  const v = cleanText(value, 2000, { required, field });
  if (!v) return null;
  let parsed;
  try {
    parsed = new URL(v);
  } catch {
    throw catalogError('INVALID_URL', `${field} must be a full http(s) link.`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw catalogError('INVALID_URL', `${field} must start with http:// or https://.`);
  }
  return parsed.toString();
}

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'category';
}

function squash(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function cleanKeywords(value) {
  const list = Array.isArray(value)
    ? value
    : String(value || '').split(/[,\n]/);
  const out = [];
  for (const raw of list) {
    const k = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (k && k.length <= 60 && !out.includes(k)) out.push(k);
    if (out.length >= 30) break;
  }
  return out;
}

function cleanPlatforms(value) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) return null;
  const list = (Array.isArray(value) ? value : String(value).split(','))
    .map((p) => String(p || '').trim().toLowerCase())
    .filter(Boolean);
  for (const p of list) {
    if (!LINK_PLATFORMS.includes(p)) throw catalogError('INVALID_INPUT', `Unknown platform "${p}".`);
  }
  return [...new Set(list)];
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

async function ensureDefaultCategories(workspaceId) {
  let created = 0;
  for (let i = 0; i < DEFAULT_MAIN_CATEGORIES.length; i++) {
    const c = DEFAULT_MAIN_CATEGORIES[i];
    const row = await queryOne(
      `INSERT INTO course_categories (workspace_id, name, slug, emoji, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, slug) DO NOTHING
       RETURNING id`,
      [workspaceId, c.name, c.slug, c.emoji, (i + 1) * 10]
    );
    if (row) created += 1;
  }
  return { created };
}

async function listCategories(workspaceId, { activeOnly = false } = {}) {
  return await query(
    `SELECT c.id, c.name, c.slug, c.emoji, c.description, c.sort_order, c.is_active,
            c.created_at, c.updated_at,
            (SELECT COUNT(*)::int FROM courses k
              WHERE k.workspace_id = c.workspace_id AND k.category_id = c.id AND k.is_active) AS course_count,
            (SELECT COUNT(*)::int FROM knowledge_source_categories m
              JOIN knowledge_sources s ON s.id = m.source_id AND s.workspace_id = m.workspace_id
              WHERE m.workspace_id = c.workspace_id AND m.category_id = c.id AND s.is_active) AS document_count
     FROM course_categories c
     WHERE c.workspace_id = $1 AND ($2::boolean = false OR c.is_active)
     ORDER BY c.sort_order ASC, c.name ASC`,
    [workspaceId, Boolean(activeOnly)]
  );
}

async function getCategory(workspaceId, categoryId) {
  if (!isUuid(categoryId)) return null;
  return await queryOne(
    'SELECT * FROM course_categories WHERE id = $1 AND workspace_id = $2',
    [String(categoryId), workspaceId]
  );
}

async function createCategory(workspaceId, input = {}) {
  const name = cleanText(input.name, 80, { required: true, field: 'Name' });
  const slug = slugify(input.slug || name);
  const exists = await queryOne('SELECT id FROM course_categories WHERE workspace_id = $1 AND slug = $2', [workspaceId, slug]);
  if (exists) throw catalogError('DUPLICATE', 'A category with this name already exists.', 409);
  const maxOrder = await queryOne('SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM course_categories WHERE workspace_id = $1', [workspaceId]);
  return await queryOne(
    `INSERT INTO course_categories (workspace_id, name, slug, emoji, description, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      workspaceId,
      name,
      slug,
      cleanText(input.emoji, 16),
      cleanMultiline(input.description, 2000, 'Description'),
      Number.isInteger(input.sortOrder) ? input.sortOrder : (maxOrder?.m || 0) + 10,
      input.isActive === undefined ? true : Boolean(input.isActive)
    ]
  );
}

async function updateCategory(workspaceId, categoryId, input = {}) {
  const id = requireUuid(categoryId, 'Category');
  const current = await getCategory(workspaceId, id);
  if (!current) throw catalogError('NOT_FOUND', 'Category not found.', 404);
  const name = input.name === undefined ? current.name : cleanText(input.name, 80, { required: true, field: 'Name' });
  return await queryOne(
    `UPDATE course_categories
     SET name = $3, emoji = $4, description = $5, sort_order = $6, is_active = $7, updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2
     RETURNING *`,
    [
      id,
      workspaceId,
      name,
      input.emoji === undefined ? current.emoji : cleanText(input.emoji, 16),
      input.description === undefined ? current.description : cleanMultiline(input.description, 2000, 'Description'),
      Number.isInteger(input.sortOrder) ? input.sortOrder : current.sort_order,
      input.isActive === undefined ? current.is_active : Boolean(input.isActive)
    ]
  );
}

async function deleteCategory(workspaceId, categoryId) {
  const id = requireUuid(categoryId, 'Category');
  const inUse = await queryOne(
    'SELECT COUNT(*)::int AS n FROM courses WHERE workspace_id = $1 AND category_id = $2',
    [workspaceId, id]
  );
  if (inUse?.n > 0) {
    throw catalogError('CATEGORY_IN_USE', 'Remove or move this category\'s courses first, or switch the category off instead.', 409);
  }
  // Documents tagged with the category stay in the Knowledge Hub; only the tag is removed.
  const removed = await queryOne(
    'DELETE FROM course_categories WHERE id = $1 AND workspace_id = $2 RETURNING id',
    [id, workspaceId]
  );
  if (!removed) throw catalogError('NOT_FOUND', 'Category not found.', 404);
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Catalog courses
// ---------------------------------------------------------------------------

async function listCourses(workspaceId, { categoryId = null, activeOnly = false } = {}) {
  return await query(
    `SELECT k.id, k.category_id, k.name, k.duration_text, k.fee_text, k.page_url, k.description,
            k.knowledge_source_id, s.source_name AS knowledge_source_name,
            k.sort_order, k.is_active, k.created_at, k.updated_at
     FROM courses k
     LEFT JOIN knowledge_sources s ON s.id = k.knowledge_source_id AND s.workspace_id = k.workspace_id
     WHERE k.workspace_id = $1
       AND ($2::uuid IS NULL OR k.category_id = $2)
       AND ($3::boolean = false OR k.is_active)
     ORDER BY k.sort_order ASC, k.name ASC`,
    [workspaceId, categoryId && isUuid(categoryId) ? categoryId : null, Boolean(activeOnly)]
  );
}

async function getCourse(workspaceId, courseId) {
  if (!isUuid(courseId)) return null;
  return await queryOne(
    `SELECT k.*, c.name AS category_name, c.emoji AS category_emoji
     FROM courses k
     JOIN course_categories c ON c.id = k.category_id AND c.workspace_id = k.workspace_id
     WHERE k.id = $1 AND k.workspace_id = $2`,
    [String(courseId), workspaceId]
  );
}

async function assertSourceInWorkspace(workspaceId, sourceId) {
  if (!sourceId) return null;
  const id = requireUuid(sourceId, 'Brochure document');
  const row = await queryOne('SELECT id FROM knowledge_sources WHERE id = $1 AND workspace_id = $2', [id, workspaceId]);
  if (!row) throw catalogError('INVALID_INPUT', 'The brochure document was not found.');
  return id;
}

async function createCourse(workspaceId, input = {}) {
  const categoryId = requireUuid(input.categoryId, 'Category');
  if (!(await getCategory(workspaceId, categoryId))) throw catalogError('INVALID_INPUT', 'Category not found.');
  const maxOrder = await queryOne(
    'SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM courses WHERE workspace_id = $1 AND category_id = $2',
    [workspaceId, categoryId]
  );
  return await queryOne(
    `INSERT INTO courses (workspace_id, category_id, name, duration_text, fee_text, page_url, description,
                          knowledge_source_id, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      workspaceId,
      categoryId,
      cleanText(input.name, 160, { required: true, field: 'Course name' }),
      cleanText(input.durationText, 80),
      cleanText(input.feeText, 120),
      cleanUrl(input.pageUrl, { field: 'Course page link' }),
      cleanMultiline(input.description, 4000, 'Description'),
      await assertSourceInWorkspace(workspaceId, input.knowledgeSourceId || null),
      Number.isInteger(input.sortOrder) ? input.sortOrder : (maxOrder?.m || 0) + 10,
      input.isActive === undefined ? true : Boolean(input.isActive)
    ]
  );
}

async function updateCourse(workspaceId, courseId, input = {}) {
  const id = requireUuid(courseId, 'Course');
  const current = await queryOne('SELECT * FROM courses WHERE id = $1 AND workspace_id = $2', [id, workspaceId]);
  if (!current) throw catalogError('NOT_FOUND', 'Course not found.', 404);
  let categoryId = current.category_id;
  if (input.categoryId !== undefined) {
    categoryId = requireUuid(input.categoryId, 'Category');
    if (!(await getCategory(workspaceId, categoryId))) throw catalogError('INVALID_INPUT', 'Category not found.');
  }
  const pick = (key, fn) => (input[key] === undefined ? undefined : fn(input[key]));
  const name = pick('name', (v) => cleanText(v, 160, { required: true, field: 'Course name' }));
  const durationText = pick('durationText', (v) => cleanText(v, 80));
  const feeText = pick('feeText', (v) => cleanText(v, 120));
  const pageUrl = pick('pageUrl', (v) => cleanUrl(v, { field: 'Course page link' }));
  const description = pick('description', (v) => cleanMultiline(v, 4000, 'Description'));
  const sourceId = input.knowledgeSourceId === undefined
    ? current.knowledge_source_id
    : await assertSourceInWorkspace(workspaceId, input.knowledgeSourceId || null);
  return await queryOne(
    `UPDATE courses
     SET category_id = $3, name = $4, duration_text = $5, fee_text = $6, page_url = $7, description = $8,
         knowledge_source_id = $9, sort_order = $10, is_active = $11, updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2
     RETURNING *`,
    [
      id,
      workspaceId,
      categoryId,
      name === undefined ? current.name : name,
      durationText === undefined ? current.duration_text : durationText,
      feeText === undefined ? current.fee_text : feeText,
      pageUrl === undefined ? current.page_url : pageUrl,
      description === undefined ? current.description : description,
      sourceId,
      Number.isInteger(input.sortOrder) ? input.sortOrder : current.sort_order,
      input.isActive === undefined ? current.is_active : Boolean(input.isActive)
    ]
  );
}

async function deleteCourse(workspaceId, courseId) {
  const id = requireUuid(courseId, 'Course');
  const removed = await queryOne('DELETE FROM courses WHERE id = $1 AND workspace_id = $2 RETURNING id', [id, workspaceId]);
  if (!removed) throw catalogError('NOT_FOUND', 'Course not found.', 404);
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Category tags on Knowledge Hub documents
// ---------------------------------------------------------------------------

async function listSourceCategories(workspaceId) {
  return await query(
    `SELECT m.source_id, m.category_id
     FROM knowledge_source_categories m
     WHERE m.workspace_id = $1`,
    [workspaceId]
  );
}

async function getSourceCategory(workspaceId, sourceId) {
  if (!isUuid(sourceId)) return null;
  return await queryOne(
    `SELECT c.id, c.name, c.emoji
     FROM knowledge_source_categories m
     JOIN course_categories c ON c.id = m.category_id AND c.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.source_id = $2`,
    [workspaceId, String(sourceId)]
  );
}

async function setSourceCategories(workspaceId, sourceIds = [], categoryId = null) {
  const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : [sourceIds]).map((s) => String(s || '').trim()))];
  if (ids.length < 1 || ids.length > 100 || !ids.every(isUuid)) {
    throw catalogError('INVALID_INPUT', 'Choose between 1 and 100 documents.');
  }
  const owned = await query(
    'SELECT id FROM knowledge_sources WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
    [workspaceId, ids]
  );
  if (owned.length !== ids.length) throw catalogError('INVALID_INPUT', 'One or more documents were not found.');

  if (!categoryId) {
    await execute(
      'DELETE FROM knowledge_source_categories WHERE workspace_id = $1 AND source_id = ANY($2::uuid[])',
      [workspaceId, ids]
    );
    return { updated: ids.length, categoryId: null };
  }
  const catId = requireUuid(categoryId, 'Category');
  if (!(await getCategory(workspaceId, catId))) throw catalogError('INVALID_INPUT', 'Category not found.');
  for (const id of ids) {
    await execute(
      `INSERT INTO knowledge_source_categories (source_id, workspace_id, category_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (source_id) DO UPDATE SET category_id = EXCLUDED.category_id, updated_at = NOW()`,
      [id, workspaceId, catId]
    );
  }
  return { updated: ids.length, categoryId: catId };
}

/** Best-effort category for a document file name, from the default category keywords. */
function guessCategorySlugForName(name) {
  const s = squash(name);
  if (!s) return null;
  // Short terms (aws, ios, seo...) only count at the start of a word, so "scenarios"
  // is not iOS; longer terms may appear anywhere ("VirajeTech_MultiCloud_DevOps").
  const words = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hit = (m) => (m.length <= 4 ? words.some((w) => w.startsWith(m)) : s.includes(m));
  for (const c of DEFAULT_MAIN_CATEGORIES) {
    if (c.match.some(hit)) return c.slug;
  }
  return null;
}

/** Tag untagged documents whose file name clearly names a category. Never re-tags. */
async function autoTagUntaggedSources(workspaceId) {
  const categories = await listCategories(workspaceId);
  const bySlug = new Map(categories.map((c) => [c.slug, c.id]));
  const sources = await query(
    `SELECT s.id, s.source_name
     FROM knowledge_sources s
     WHERE s.workspace_id = $1 AND s.is_active
       AND NOT EXISTS (SELECT 1 FROM knowledge_source_categories m WHERE m.source_id = s.id)`,
    [workspaceId]
  );
  let tagged = 0;
  for (const s of sources) {
    const slug = guessCategorySlugForName(s.source_name);
    const catId = slug ? bySlug.get(slug) : null;
    if (!catId) continue;
    await execute(
      `INSERT INTO knowledge_source_categories (source_id, workspace_id, category_id)
       VALUES ($1, $2, $3) ON CONFLICT (source_id) DO NOTHING`,
      [s.id, workspaceId, catId]
    );
    tagged += 1;
  }
  return { tagged, untouched: sources.length - tagged };
}

const TITLE_WORDS = [
  'administrator', 'architecture', 'professional', 'intelligence', 'engineering', 'development', 'fundamentals',
  'specialty', 'speciality', 'networking', 'kubernetes', 'kuberenetes', 'practitioner', 'associate', 'certified',
  'solutions', 'solution', 'architect', 'developer', 'security', 'advanced', 'machine', 'learning', 'analytics',
  'engineer', 'terraform', 'ansible', 'database', 'program', 'sysops', 'devops', 'mlops', 'cloud', 'course',
  'alexa', 'skill', 'data', 'sap', 'aws', 'gcp', 'azure', 'java', 'python', 'full', 'stack', 'prompt', 'generative', 'ai'
];
const TITLE_CASE = { aws: 'AWS', gcp: 'GCP', sap: 'SAP', ai: 'AI', devops: 'DevOps', mlops: 'MLOps', sysops: 'SysOps', kuberenetes: 'Kubernetes' };

function splitRun(run) {
  // Greedy split of a glued lowercase run ("advancednetworkingspecialty") into known words.
  const out = [];
  let rest = run;
  while (rest) {
    const word = TITLE_WORDS.filter((w) => rest.startsWith(w)).sort((a, b) => b.length - a.length)[0];
    if (!word) { out.push(rest); break; }
    out.push(word);
    rest = rest.slice(word.length);
  }
  return out;
}

/** Readable course title from a file name: "aws-advancednetworkingspecialty2 (1).pdf" -> "AWS Advanced Networking Specialty". */
function titleFromFileName(fileName, fallback = 'Course') {
  const base = String(fileName || '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/\(\d+\)/g, ' ')
    .replace(/[_\-.]+/g, ' ')
    .replace(/\d+/g, ' ');
  const words = base.toLowerCase().split(/\s+/).filter(Boolean).flatMap(splitRun);
  const title = words.map((w) => TITLE_CASE[w] || (w.charAt(0).toUpperCase() + w.slice(1))).join(' ').trim();
  return title || fallback;
}

/**
 * What a category offers in the Telegram flow: its ready course documents (each with a
 * title taken from the document) and its active catalog courses.
 */
async function getCategoryOfferings(workspaceId, categoryId) {
  const category = await getCategory(workspaceId, categoryId);
  if (!category || !category.is_active) return null;

  const messagingKnowledge = require('./messagingKnowledge');
  const docs = await query(
    `SELECT s.*
     FROM knowledge_source_categories m
     JOIN knowledge_sources s ON s.id = m.source_id AND s.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.category_id = $2
       AND s.is_active AND s.ingestion_status = 'ready'
     ORDER BY s.created_at ASC
     LIMIT 40`,
    [workspaceId, category.id]
  );
  const documents = [];
  const seenTitles = new Set();
  for (const source of docs) {
    const chunks = await query(
      `SELECT content FROM knowledge_chunks
       WHERE workspace_id = $1 AND source_id = $2 AND generation = $3
       ORDER BY chunk_index ASC LIMIT 2`,
      [workspaceId, source.id, source.active_generation || 1]
    );
    const extracted = messagingKnowledge.extractCourseTitleFromSource(source, chunks);
    // Brochures often only say "CERTIFIED AWS PROGRAM": fall back to the file name when
    // the document's own title is just the category name.
    const fromFileName = squash(String(source.source_name || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/\(\d+\)/g, '')).replace(/^virajetech/, '');
    const title = squash(extracted) === squash(category.name) || squash(extracted).length < 3 || squash(extracted) === fromFileName
      ? titleFromFileName(source.source_name, category.name)
      : extracted;
    const key = squash(title);
    if (seenTitles.has(key)) continue; // duplicate uploads of the same brochure
    seenTitles.add(key);
    documents.push({ sourceId: source.id, title });
  }
  const courses = await listCourses(workspaceId, { categoryId: category.id, activeOnly: true });
  const links = await listLinks(workspaceId, { activeOnly: true, categoryId: category.id });
  return { category, documents, courses, links };
}

// ---------------------------------------------------------------------------
// Optional import of the website's course list
// ---------------------------------------------------------------------------

async function importSiteCourses(workspaceId) {
  await ensureDefaultCategories(workspaceId);
  const categories = await listCategories(workspaceId);
  const bySlug = new Map(categories.map((c) => [c.slug, c]));
  const sources = await query(
    'SELECT id, source_name FROM knowledge_sources WHERE workspace_id = $1 AND is_active',
    [workspaceId]
  );
  let created = 0;
  let skipped = 0;
  let linkedBrochures = 0;
  for (const [slug, list] of Object.entries(SITE_COURSES)) {
    const category = bySlug.get(slug);
    if (!category) continue;
    const existing = await query('SELECT lower(name) AS n FROM courses WHERE workspace_id = $1 AND category_id = $2', [workspaceId, category.id]);
    const have = new Set(existing.map((r) => r.n));
    let order = existing.length * 10;
    for (const [name, duration, href] of list) {
      if (have.has(name.toLowerCase())) { skipped += 1; continue; }
      const brochure = findBrochureForCourse(name, sources);
      order += 10;
      await execute(
        `INSERT INTO courses (workspace_id, category_id, name, duration_text, fee_text, page_url, knowledge_source_id, sort_order)
         VALUES ($1, $2, $3, $4, 'On request', $5, $6, $7)`,
        [workspaceId, category.id, name, duration, `${SITE_BASE_URL}${href}`, brochure, order]
      );
      if (brochure) linkedBrochures += 1;
      created += 1;
    }
  }
  return { created, skipped, linkedBrochures };
}

const BROCHURE_STOP = new Set(['course', 'courses', 'the', 'and', 'in', 'of', 'program', 'specialty', 'speciality', 'associate', 'professional', 'engineer']);
function findBrochureForCourse(courseName, sources) {
  const tokens = String(courseName).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !BROCHURE_STOP.has(t));
  if (tokens.length < 2) return null;
  const match = sources.find((s) => {
    const n = squash(s.source_name);
    return tokens.every((t) => n.includes(t));
  });
  return match ? match.id : null;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

async function listLinks(workspaceId, { activeOnly = false, categoryId = null, courseId = null } = {}) {
  return await query(
    `SELECT l.id, l.title, l.url, l.purpose, l.share_when, l.keywords, l.platforms,
            l.category_id, c.name AS category_name, l.course_id, k.name AS course_name,
            l.sort_order, l.is_active, l.created_at, l.updated_at
     FROM knowledge_links l
     LEFT JOIN course_categories c ON c.id = l.category_id AND c.workspace_id = l.workspace_id
     LEFT JOIN courses k ON k.id = l.course_id AND k.workspace_id = l.workspace_id
     WHERE l.workspace_id = $1
       AND ($2::boolean = false OR l.is_active)
       AND ($3::uuid IS NULL OR l.category_id = $3)
       AND ($4::uuid IS NULL OR l.course_id = $4)
     ORDER BY l.sort_order ASC, l.created_at ASC`,
    [
      workspaceId,
      Boolean(activeOnly),
      categoryId && isUuid(categoryId) ? categoryId : null,
      courseId && isUuid(courseId) ? courseId : null
    ]
  );
}

async function normalizeLinkInput(workspaceId, input, current = null) {
  const has = (k) => input[k] !== undefined;
  const categoryId = has('categoryId')
    ? (input.categoryId ? requireUuid(input.categoryId, 'Category') : null)
    : current?.category_id || null;
  if (categoryId && !(await getCategory(workspaceId, categoryId))) throw catalogError('INVALID_INPUT', 'Category not found.');
  const courseId = has('courseId')
    ? (input.courseId ? requireUuid(input.courseId, 'Course') : null)
    : current?.course_id || null;
  if (courseId && !(await queryOne('SELECT id FROM courses WHERE id = $1 AND workspace_id = $2', [courseId, workspaceId]))) {
    throw catalogError('INVALID_INPUT', 'Course not found.');
  }
  return {
    title: has('title') ? cleanText(input.title, 160, { required: true, field: 'Title' }) : current.title,
    url: has('url') ? cleanUrl(input.url, { required: true, field: 'Link' }) : current.url,
    purpose: has('purpose') ? cleanMultiline(input.purpose, 1000, 'Purpose') : current?.purpose || null,
    shareWhen: has('shareWhen') ? cleanMultiline(input.shareWhen, 1000, 'When to share') : current?.share_when || null,
    keywords: has('keywords') ? cleanKeywords(input.keywords) : current?.keywords || [],
    platforms: has('platforms') ? cleanPlatforms(input.platforms) : current?.platforms || null,
    categoryId,
    courseId,
    isActive: has('isActive') ? Boolean(input.isActive) : current ? current.is_active : true,
    sortOrder: Number.isInteger(input.sortOrder) ? input.sortOrder : current?.sort_order ?? 0
  };
}

async function createLink(workspaceId, input = {}) {
  if (input.title === undefined || input.url === undefined) throw catalogError('INVALID_INPUT', 'Title and link are required.');
  const v = await normalizeLinkInput(workspaceId, input, null);
  return await queryOne(
    `INSERT INTO knowledge_links (workspace_id, title, url, purpose, share_when, keywords, platforms,
                                  category_id, course_id, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, $9, $10, $11)
     RETURNING *`,
    [workspaceId, v.title, v.url, v.purpose, v.shareWhen, v.keywords, v.platforms, v.categoryId, v.courseId, v.sortOrder, v.isActive]
  );
}

async function updateLink(workspaceId, linkId, input = {}) {
  const id = requireUuid(linkId, 'Link');
  const current = await queryOne('SELECT * FROM knowledge_links WHERE id = $1 AND workspace_id = $2', [id, workspaceId]);
  if (!current) throw catalogError('NOT_FOUND', 'Link not found.', 404);
  const v = await normalizeLinkInput(workspaceId, input, current);
  return await queryOne(
    `UPDATE knowledge_links
     SET title = $3, url = $4, purpose = $5, share_when = $6, keywords = $7::text[], platforms = $8::text[],
         category_id = $9, course_id = $10, sort_order = $11, is_active = $12, updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2
     RETURNING *`,
    [id, workspaceId, v.title, v.url, v.purpose, v.shareWhen, v.keywords, v.platforms, v.categoryId, v.courseId, v.sortOrder, v.isActive]
  );
}

async function deleteLink(workspaceId, linkId) {
  const id = requireUuid(linkId, 'Link');
  const removed = await queryOne('DELETE FROM knowledge_links WHERE id = $1 AND workspace_id = $2 RETURNING id', [id, workspaceId]);
  if (!removed) throw catalogError('NOT_FOUND', 'Link not found.', 404);
  return { deleted: true };
}

const MATCH_STOP = new Set([
  'the', 'is', 'are', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'with', 'and', 'or', 'do', 'you', 'i', 'we', 'my',
  'your', 'this', 'that', 'it', 'can', 'how', 'what', 'when', 'where', 'who', 'please', 'me', 'about', 'link',
  'links', 'send', 'share', 'give', 'want', 'need', 'course', 'courses', 'details', 'detail', 'pls', 'plz', 'sir', 'mam'
]);

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s+#.-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((w) => w.length >= 2 && !MATCH_STOP.has(w));
}

function platformAllows(link, platform) {
  if (!Array.isArray(link.platforms) || link.platforms.length === 0) return true;
  const wanted = platform === 'comments' ? COMMENT_PLATFORMS : [platform];
  return link.platforms.some((p) => wanted.includes(p));
}

/**
 * Links relevant to a message. A keyword hit (whole phrase) counts most, then words of
 * the title, linked course/category, "when to share" and purpose.
 */
function scoreLink(link, text, words) {
  const lower = ` ${String(text || '').toLowerCase()} `;
  let score = 0;
  for (const k of link.keywords || []) {
    if (k && lower.includes(String(k).toLowerCase())) score += 3;
  }
  const fieldWords = (value, weight) => {
    const set = new Set(tokens(value));
    for (const w of words) if (set.has(w)) score += weight;
  };
  fieldWords(link.title, 1.5);
  fieldWords(`${link.course_name || ''} ${link.category_name || ''}`, 1.5);
  fieldWords(link.share_when, 1);
  fieldWords(link.purpose, 0.5);
  return score;
}

async function findRelevantLinks({ workspaceId, text, platform = 'comments', limit = 3, minScore = 1.5 } = {}) {
  const words = tokens(text);
  if (!workspaceId || (!words.length && !String(text || '').trim())) return [];
  const links = (await listLinks(workspaceId, { activeOnly: true }).catch(() => [])).filter((l) => platformAllows(l, platform));
  return links
    .map((l) => ({ ...l, score: scoreLink(l, text, words) }))
    .filter((l) => l.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function formatLinksBlock(links = []) {
  if (!links.length) return '';
  return links
    .map((l) => [
      `- ${l.title}: ${l.url}`,
      l.purpose ? `  Purpose: ${l.purpose}` : '',
      l.share_when ? `  Share when: ${l.share_when}` : '',
      l.course_name ? `  Course: ${l.course_name}` : l.category_name ? `  Category: ${l.category_name}` : ''
    ].filter(Boolean).join('\n'))
    .join('\n');
}

/** True when a message names a category ("aws", "Full Stack", "genai"...). */
function textMentionsCategory(text, category) {
  const s = squash(text);
  const words = String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const def = DEFAULT_MAIN_CATEGORIES.find((d) => d.slug === category.slug);
  const terms = [squash(category.name), ...(def ? def.match : [])].filter(Boolean);
  return terms.some((m) => (m.length <= 4 ? words.some((w) => w === m || w.startsWith(m)) : s.includes(m)));
}

/**
 * Catalog facts relevant to a message (categories named in it and their courses), as
 * plain text for an AI prompt. Empty when the catalog is empty or nothing matches.
 */
async function buildCatalogFacts({ workspaceId, text, maxCourses = 12 } = {}) {
  const categories = await listCategories(workspaceId, { activeOnly: true }).catch(() => []);
  if (categories.length === 0) return '';
  const words = new Set(tokens(text));
  const lines = [`Course categories offered: ${categories.map((c) => c.name).join(', ')}.`];
  const allCourses = await listCourses(workspaceId, { activeOnly: true }).catch(() => []);
  const catById = new Map(categories.map((c) => [c.id, c]));
  const matchedCats = categories.filter((c) => textMentionsCategory(text, c));
  const matchedCourses = allCourses.filter((k) => {
    const t = tokens(k.name).filter((w) => !catById.get(k.category_id) || squash(catById.get(k.category_id).name) !== w);
    return t.length > 0 && t.every((w) => words.has(w));
  });
  const chosen = [...matchedCourses];
  for (const c of matchedCats) {
    for (const k of allCourses) if (k.category_id === c.id && !chosen.includes(k)) chosen.push(k);
  }
  for (const k of chosen.slice(0, maxCourses)) {
    const cat = catById.get(k.category_id);
    lines.push(`- ${k.name}${cat ? ` (${cat.name})` : ''}${k.duration_text ? `, ${k.duration_text}` : ''}${k.fee_text ? `, fee: ${k.fee_text}` : ''}${k.page_url ? `, page: ${k.page_url}` : ''}${k.description ? `. ${k.description.slice(0, 300)}` : ''}`);
  }
  return lines.join('\n');
}

module.exports = {
  DEFAULT_MAIN_CATEGORIES,
  isUuid,
  ensureDefaultCategories,
  listCategories,
  getCategory,
  createCategory,
  updateCategory,
  deleteCategory,
  listCourses,
  getCourse,
  createCourse,
  updateCourse,
  deleteCourse,
  listSourceCategories,
  getSourceCategory,
  setSourceCategories,
  guessCategorySlugForName,
  autoTagUntaggedSources,
  getCategoryOfferings,
  importSiteCourses,
  findBrochureForCourse,
  titleFromFileName,
  listLinks,
  createLink,
  updateLink,
  deleteLink,
  findRelevantLinks,
  formatLinksBlock,
  buildCatalogFacts,
  textMentionsCategory,
  scoreLink
};
