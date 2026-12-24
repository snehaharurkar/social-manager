/**
 * Centralized Business Knowledge Retrieval Service for SocialManager agents.
 *
 * Adapted from OpenSetter (`lib/ai-setter/knowledge.ts`, `schema/knowledge-base.sql` - MIT License)
 * for SocialManager's PostgreSQL tables (`brand_knowledge`, `whatsapp_knowledge`, `settings`).
 * Reusable across Comment Engagement, WhatsApp, Telegram, and Email agents.
 */

const { query, getSetting } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const courseCatalog = require('../knowledge/courseCatalog');

const STOP_WORDS = new Set([
  'the', 'is', 'are', 'a', 'an', 'of', 'to', 'in', 'for', 'on', 'with', 'and', 'or', 'do', 'you',
  'i', 'we', 'my', 'your', 'this', 'that', 'it', 'can', 'how', 'much', 'what', 'when', 'where',
  'who', 'why', 'please', 'share', 'details', 'tell', 'me', 'about', 'if', 'am', 'be', 'have'
]);

function tokenizeQuery(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s$€£₹%+-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function scoreDocument(doc, queryText, queryTokens) {
  const title = String(doc.title || '').toLowerCase();
  const content = String(doc.content || '').toLowerCase();
  const category = String(doc.category || '').toLowerCase();
  const tags = String(doc.tags || '').toLowerCase();
  const hay = `${title} ${category} ${tags} ${content}`;

  if (!content.trim()) return 0;

  let hits = 0;
  let titleHits = 0;
  let tagHits = 0;

  for (const tk of queryTokens) {
    if (hay.includes(tk)) hits += 1;
    if (title.includes(tk)) titleHits += 1;
    if (tags.includes(tk) || category.includes(tk)) tagHits += 1;
  }

  // Exact topic synonyms boost (e.g. cost/fee -> pricing, fresher/beginner -> eligibility)
  const qLower = String(queryText || '').toLowerCase();
  let semanticBoost = 0;
  if (/(price|cost|fee|fees|expensive|cheap|discount|pay|installment|emi|rupee|\$|eur)/i.test(qLower) &&
      /(pricing|price|cost|fee|tuition|plan|\$|usd|inr)/i.test(hay)) {
    semanticBoost += 2.5;
  }
  if (/(beginner|fresher|coding|experience|prerequisite|eligible|eligibility|background|join)/i.test(qLower) &&
      /(eligib|beginner|fresher|prerequisite|no coding|anyone|requirement)/i.test(hay)) {
    semanticBoost += 2.5;
  }
  if (/(curriculum|syllabus|module|topics|learn|cover|duration|weeks|months|hours)/i.test(qLower) &&
      /(curriculum|syllabus|module|week|month|project|course)/i.test(hay)) {
    semanticBoost += 2.5;
  }
  if (/(enroll|enrol|join|register|apply|buy|sign up|booking|start|batch)/i.test(qLower) &&
      /(enroll|enrol|apply|register|batch|start|link|join)/i.test(hay)) {
    semanticBoost += 2.0;
  }
  if (/(placement|job|career|internship|certificate|guarantee)/i.test(qLower) &&
      /(placement|job|career|internship|certificate|alumni)/i.test(hay)) {
    semanticBoost += 2.5;
  }
  if (/(working professional|job|weekend|evening|timing|schedule|flexible|recorded)/i.test(qLower) &&
      /(working|professional|weekend|flexible|recorded|self-paced|live)/i.test(hay)) {
    semanticBoost += 2.5;
  }

  const overlapRatio = queryTokens.length > 0 ? hits / queryTokens.length : 0;
  return overlapRatio * 4 + titleHits * 1.8 + tagHits * 1.4 + semanticBoost;
}

function detectKnowledgeContradictions(sources = []) {
  const contradictions = [];
  const priceDocs = sources.filter((s) =>
    /(pricing|price|cost|fee|tuition)/i.test(`${s.category} ${s.title}`)
  );

  if (priceDocs.length >= 2) {
    const docCurrencies = priceDocs.map((d) => {
      const nums = Array.from(String(d.content || '').matchAll(/(\$|€|£|₹|USD|INR)\s*\d+(?:[.,]\d+)?/gi))
        .map((m) => m[0].replace(/\s+/g, '').toUpperCase());
      return { id: d.id, title: d.title, prices: Array.from(new Set(nums)) };
    });
    const uniquePrices = new Set(docCurrencies.flatMap((x) => x.prices));
    if (uniquePrices.size > 1 && docCurrencies.filter((d) => d.prices.length > 0).length >= 2) {
      contradictions.push(
        `Conflicting pricing figures found across knowledge sources (${docCurrencies.map((d) => `${d.title}: ${d.prices.join('/')}`).join('; ')})`
      );
    }
  }
  return contradictions;
}

/**
 * Retrieves grounded business knowledge from workspace PostgreSQL tables cleanly.
 * Attaches source citations, checks freshness, and flags missing or contradictory facts.
 */
async function retrieveBusinessKnowledge({
  workspaceId,
  queryText = '',
  postContext = '',
  limit = 6,
  minScore = 1.1,
  sourceIds = null,
  linkPlatform = 'comments'
} = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const combinedQuery = `${queryText || ''} ${postContext || ''}`.trim();
  const queryTokens = tokenizeQuery(combinedQuery);
  const cleanSourceIds = Array.isArray(sourceIds)
    ? sourceIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];

  const [brandRows, waRows, hubChunks, igKbText, waKbText, brandDesc] = await Promise.all([
    query(
      `SELECT id, title, category, content, tags, updated_at
       FROM brand_knowledge
       WHERE workspace_id = $1 AND is_active = 1
       ORDER BY updated_at DESC, id DESC
       LIMIT 60`,
      [wsId]
    ).catch(() => []),
    query(
      `SELECT id, title, COALESCE(category, 'general') AS category, content, '' AS tags, updated_at
       FROM whatsapp_knowledge
       WHERE workspace_id = $1 AND COALESCE(is_active, 1) = 1
       ORDER BY updated_at DESC, id DESC
       LIMIT 40`,
      [wsId]
    ).catch(() => []),
    (cleanSourceIds.length > 0
      ? query(
          `SELECT kc.id AS chunk_id, ks.id AS source_id, ks.source_name, kc.content,
                  COALESCE(ks.metadata->>'category', 'knowledge_hub') AS category, ks.updated_at
           FROM knowledge_chunks kc
           JOIN knowledge_sources ks ON ks.id = kc.source_id AND ks.workspace_id = kc.workspace_id
           WHERE kc.workspace_id = $1
             AND ks.is_active = TRUE
             AND ks.ingestion_status = 'ready'
             AND kc.generation = ks.active_generation
             AND ks.id = ANY($2::uuid[])
           ORDER BY kc.chunk_index ASC
           LIMIT 40`,
          [wsId, cleanSourceIds]
        )
      : query(
          `SELECT kc.id AS chunk_id, ks.id AS source_id, ks.source_name, kc.content,
                  COALESCE(ks.metadata->>'category', 'knowledge_hub') AS category, ks.updated_at
           FROM knowledge_chunks kc
           JOIN knowledge_sources ks ON ks.id = kc.source_id AND ks.workspace_id = kc.workspace_id
           WHERE kc.workspace_id = $1
             AND ks.is_active = TRUE
             AND ks.ingestion_status = 'ready'
             AND kc.generation = ks.active_generation
           ORDER BY ks.updated_at DESC, kc.chunk_index ASC
           LIMIT 60`,
          [wsId]
        )
    ).catch(() => []),
    getSetting('INSTAGRAM_KNOWLEDGE_BASE', wsId).catch(() => ''),
    getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId).catch(() => ''),
    getSetting('BRAND_DESCRIPTION', wsId).catch(() => '')
  ]);

  const candidates = [];

  for (const h of hubChunks || []) {
    candidates.push({
      id: `hub:${h.source_id}:${h.chunk_id}`,
      sourceTable: 'knowledge_hub',
      recordId: h.source_id,
      title: h.source_name,
      category: h.category || 'knowledge_hub',
      content: h.content,
      tags: 'knowledge_hub document',
      updatedAt: h.updated_at || null
    });
  }

  for (const r of brandRows) {
    candidates.push({
      id: `brand:${r.id}`,
      sourceTable: 'brand_knowledge',
      recordId: r.id,
      title: r.title,
      category: r.category || 'faq',
      content: r.content,
      tags: r.tags || '',
      updatedAt: r.updated_at || null
    });
  }
  for (const r of waRows) {
    candidates.push({
      id: `wa:${r.id}`,
      sourceTable: 'whatsapp_knowledge',
      recordId: r.id,
      title: r.title,
      category: r.category || 'general',
      content: r.content,
      tags: '',
      updatedAt: r.updated_at || null
    });
  }
  if (igKbText && String(igKbText).trim()) {
    candidates.push({
      id: 'setting:INSTAGRAM_KNOWLEDGE_BASE',
      sourceTable: 'settings',
      recordId: 'INSTAGRAM_KNOWLEDGE_BASE',
      title: 'Instagram Business Knowledge Base',
      category: 'instagram_kb',
      content: String(igKbText).trim(),
      tags: 'instagram',
      updatedAt: null
    });
  }
  if (waKbText && String(waKbText).trim() && String(waKbText).trim() !== String(igKbText).trim()) {
    candidates.push({
      id: 'setting:WHATSAPP_KNOWLEDGE_BASE',
      sourceTable: 'settings',
      recordId: 'WHATSAPP_KNOWLEDGE_BASE',
      title: 'Workspace Messaging Knowledge Base',
      category: 'messaging_kb',
      content: String(waKbText).trim(),
      tags: 'whatsapp',
      updatedAt: null
    });
  }

  const nowMs = Date.now();
  const STALE_MS = 365 * 24 * 60 * 60 * 1000;

  const scored = candidates
    .map((doc) => {
      const score = scoreDocument(doc, combinedQuery, queryTokens);
      const updatedMs = doc.updatedAt ? new Date(doc.updatedAt).getTime() : null;
      const isStale = Boolean(updatedMs && Number.isFinite(updatedMs) && (nowMs - updatedMs) > STALE_MS);
      return {
        ...doc,
        score: Number(score.toFixed(3)),
        isStale,
        excerpt: String(doc.content || '').trim().slice(0, 650)
      };
    })
    .filter((d) => d.score >= minScore || (queryTokens.length === 0 && d.content.trim().length > 0))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit));

  const contradictions = detectKnowledgeContradictions(scored);
  const staleWarnings = scored.filter((s) => s.isStale).map((s) => `Knowledge source "${s.title}" is older than 12 months.`);

  // Shared course catalog and Knowledge Hub links (kept outside the 4500-char slice so
  // a link the agent may share is never cut off).
  let catalogFacts = '';
  let links = [];
  try {
    [catalogFacts, links] = await Promise.all([
      courseCatalog.buildCatalogFacts({ workspaceId: wsId, text: combinedQuery, maxCourses: 8 }),
      courseCatalog.findRelevantLinks({ workspaceId: wsId, text: combinedQuery, platform: linkPlatform, limit: 3 })
    ]);
  } catch {
    catalogFacts = '';
    links = [];
  }
  const hasCatalogCourses = /\n- /.test(catalogFacts);

  const factsBlock = [
    links.length > 0 ? `[SHAREABLE LINKS]\n${courseCatalog.formatLinksBlock(links)}` : '',
    hasCatalogCourses ? `[COURSE CATALOG]\n${catalogFacts.slice(0, 1500)}` : '',
    scored
      .map((s) => `[Source ${s.id} | ${s.title} (${s.category})]: ${s.content}`)
      .join('\n\n')
      .slice(0, 4500)
  ].filter(Boolean).join('\n\n');

  return {
    workspaceId: wsId,
    brandDescription: brandDesc || '',
    sources: scored.map(({ content, ...meta }) => ({ ...meta, content })),
    factsBlock,
    links: links.map(({ id, title, url, purpose, share_when: shareWhen }) => ({ id, title, url, purpose, shareWhen })),
    hasRelevantCoverage: scored.length > 0 || links.length > 0 || hasCatalogCourses,
    contradictions,
    staleWarnings
  };
}

module.exports = {
  tokenizeQuery,
  detectKnowledgeContradictions,
  retrieveBusinessKnowledge
};
