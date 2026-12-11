/**
 * Deterministic Reply Verification & Safety Guard Stack for SocialManager Comment Agent.
 *
 * Combines and adapts:
 * - Meta YouTube Comment MCP (`comment_bot.py` `guard_check`, `style_sanitize`, `_too_similar` - MIT License)
 * - OpenSetter (`lib/ai-setter/safety.ts` `findOutboundCommitments`, `isMeaningfullyRepetitiveReply`, `containsSecretMaterial` - MIT License)
 */

const { guardAiOutput } = require('../promptGuard');

const COMMITMENT_PATTERNS = [
  { code: 'financial_promise', re: /\b(?:i|we)(?:'ll| will| can)?\s+(?:offer|give|send|issue|guarantee|approve)\s+(?:a\s+)?(?:refund|discount|cashback|compensation|100%\s+placement|job\s+guarantee)/i },
  { code: 'unverified_guarantee', re: /\b(?:100%\s+)?(?:job|placement)\s+(?:guarantee|assured|certain)\b/i },
  { code: 'legal_commitment', re: /\b(?:legal(?:ly)?\s+binding|we\s+accept\s+liability|lawsuit|attorney|settlement)\b/i }
];

const SENSITIVE_CONTENT_PATTERNS = [
  /\b(iban|routing\s+number|bank\s+account|cvv|credit\s+card|ssn|passport|otp|password)\b/i,
  /\b(smk_|sk-|sk-ant-|gsk_|AIza|EAAG)[A-Za-z0-9_-]{6,}\b/
];

const AI_TELL_STYLE_PATTERNS = [
  /^great question[!.,\s]/i,
  /\bdelve into\b|\bgame[- ]changer\b|\brobotic\b/i
];

function extractNumericTokens(text) {
  const matches = String(text || '').match(/(?:[$€£₹]\s*)?\d+(?:[.,]\d+)?%?/g) || [];
  return matches.map((m) => m.replace(/\s+/g, '').replace(/[.,]+$/, ''));
}

function canonicalNumber(token) {
  return String(token || '')
    .replace(/[$€£₹%\s]/g, '')
    .replace(/,(?=\d{3}(?:\D|$))/g, '');
}

function normalizeText(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenJaccardSimilarity(a, b) {
  const setA = new Set(normalizeText(a).split(' ').filter((w) => w.length > 2));
  const setB = new Set(normalizeText(b).split(' ').filter((w) => w.length > 2));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  return inter / (setA.size + setB.size - inter);
}

/**
 * Deterministic guard checks ensuring no invented numbers, unbacked quotes,
 * prohibited promises, leaked secrets, or repetitive template replies escape.
 */
function runReplyGroundingAndSafetyGuards({
  replyText,
  factsBlock = '',
  postContextText = '',
  recentReplies = [],
  sensitiveValues = [],
  allowedUrls = [],
  maxChars = 600
}) {
  const raw = String(replyText || '').trim();
  if (!raw) {
    return {
      ok: false,
      sanitizedReply: '',
      unbackedNumbers: [],
      unbackedQuotes: [],
      unbackedUrls: [],
      commitments: [],
      sensitiveHits: [],
      repetitive: false,
      excessiveEmojis: false,
      reasons: ['empty_reply']
    };
  }

  // Scrub any runtime secret materials immediately
  const scrubbed = guardAiOutput(raw, { sensitiveValues }).replace(/\s*[—–]\s*/g, ', ').trim().slice(0, maxChars);
  const referenceCorpus = `${factsBlock || ''}\n${postContextText || ''}`.toLowerCase();

  // 1. Number Guard (from meta-youtube-comment-mcp): every concrete numeric claim/price must exist in grounded facts
  const corpusTokens = extractNumericTokens(referenceCorpus);
  const backedNumberSet = new Set();
  for (const ct of corpusTokens) {
    const canon = canonicalNumber(ct);
    if (!canon) continue;
    backedNumberSet.add(canon);
    const asNum = Number(canon);
    if (Number.isFinite(asNum)) backedNumberSet.add(String(asNum));
  }

  const replyNums = extractNumericTokens(scrubbed);
  const unbackedNumbers = [];
  for (const numToken of replyNums) {
    const bare = canonicalNumber(numToken);
    if (!bare) continue;
    const isHighRiskNum = /[$€£₹%]/.test(numToken) || bare.length >= 2 || Number(bare) > 1;
    const asNumStr = Number.isFinite(Number(bare)) ? String(Number(bare)) : bare;
    if (isHighRiskNum && !backedNumberSet.has(bare) && !backedNumberSet.has(asNumStr)) {
      unbackedNumbers.push(numToken);
    }
  }

  // 2. Verbatim Quote Guard (from meta-youtube-comment-mcp): quoted fragments >= 12 chars must appear in reference corpus
  const quotes = Array.from(scrubbed.matchAll(/["“]([^"”]{12,})["”]/g)).map((m) => m[1]);
  const unbackedQuotes = quotes.filter((q) => !referenceCorpus.includes(q.toLowerCase()));

  // 3. Commitment Guard (adapted from opensetter/safety.ts)
  const commitments = [];
  for (const c of COMMITMENT_PATTERNS) {
    if (c.re.test(scrubbed) && !referenceCorpus.includes(c.code)) {
      commitments.push(c.code);
    }
  }

  // 4. Unbacked URL Guard: prevent LLM from inventing external product/checkout links
  const foundUrls = scrubbed.match(/https?:\/\/[^\s<>"')]+/gi) || [];
  const allowedUrlSet = new Set(
    (allowedUrls || []).map((u) => String(u || '').trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean)
  );
  const unbackedUrls = foundUrls.filter((rawUrl) => {
    const cleanUrl = String(rawUrl || '').trim().toLowerCase().replace(/[.,!?;:]+$/, '').replace(/\/+$/, '');
    if (allowedUrlSet.has(cleanUrl)) return false;
    if (referenceCorpus.includes(cleanUrl)) return false;
    return true;
  });

  // 5. Secret / Sensitive Material Guard
  const sensitiveHits = SENSITIVE_CONTENT_PATTERNS.filter((re) => re.test(scrubbed)).map((r) => r.source);

  // 6. Anti-Repetition Variance Guard (adapted from comment_bot._too_similar + opensetter)
  const repetitive = (recentReplies || []).some((old) => {
    const normCand = normalizeText(scrubbed);
    const normOld = normalizeText(old);
    if (normCand && normCand === normOld) return true;
    return tokenJaccardSimilarity(scrubbed, old) >= 0.75;
  });

  // 7. Excessive emoji check (> 3 emojis fails style check)
  const emojiMatches = scrubbed.match(/\p{Extended_Pictographic}/gu) || [];
  const excessiveEmojis = emojiMatches.length > 3;

  const aiTellHits = AI_TELL_STYLE_PATTERNS.filter((re) => re.test(scrubbed)).map((r) => r.source);

  const reasons = [];
  if (unbackedNumbers.length > 0) reasons.push(`unbacked_numbers:${unbackedNumbers.join(',')}`);
  if (unbackedQuotes.length > 0) reasons.push('unbacked_quotes');
  if (unbackedUrls.length > 0) reasons.push(`unbacked_urls:${unbackedUrls.join(',')}`);
  if (commitments.length > 0) reasons.push(`unbacked_commitments:${commitments.join(',')}`);
  if (sensitiveHits.length > 0) reasons.push('sensitive_or_secret_material');
  if (repetitive) reasons.push('repetitive_reply');
  if (excessiveEmojis) reasons.push('excessive_emojis');

  return {
    ok:
      unbackedNumbers.length === 0 &&
      unbackedQuotes.length === 0 &&
      unbackedUrls.length === 0 &&
      commitments.length === 0 &&
      sensitiveHits.length === 0,
    sanitizedReply: scrubbed,
    unbackedNumbers,
    unbackedQuotes,
    unbackedUrls,
    commitments,
    sensitiveHits,
    repetitive,
    excessiveEmojis,
    aiTellHits,
    reasons
  };
}

module.exports = {
  runReplyGroundingAndSafetyGuards,
  tokenJaccardSimilarity
};
