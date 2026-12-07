const db = require('../../server/db');
const queryOne = vi.spyOn(db, 'queryOne');
const execute = vi.spyOn(db, 'execute');
const requestContext = require('../../server/services/requestContext');
const runWithContext = vi.spyOn(requestContext, 'runWithContext');
const conversationContext = require('../../server/services/commentAgent/conversationContext');
const buildCommentConversationContext = vi.spyOn(conversationContext, 'buildCommentConversationContext');
const knowledge = require('../../server/services/commentAgent/knowledgeRetriever');
const retrieveBusinessKnowledge = vi.spyOn(knowledge, 'retrieveBusinessKnowledge');
const conversationEngine = require('../../server/services/commentAgent/conversationEngine');
const analyzeAndDraftCommentReply = vi.spyOn(conversationEngine, 'analyzeAndDraftCommentReply');
const commentProcessor = require('../../server/services/commentAgent/commentProcessor');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL = {
  id: 'youtube-channel-1',
  workspace_id: WORKSPACE_ID,
  platform: 'youtube',
  platform_id: 'youtube-account-1',
  metadata: '{}'
};
const COMMENT = {
  platformCommentId: 'youtube-comment-1',
  postId: 'video-1',
  authorId: 'viewer-1',
  authorUsername: 'viewer',
  authorName: 'Viewer',
  commentText: 'What courses do you offer?'
};
const STORED_COMMENT = {
  id: 'social-comment-1',
  workspace_id: WORKSPACE_ID,
  channel_id: CHANNEL.id,
  platform: CHANNEL.platform,
  platform_comment_id: COMMENT.platformCommentId,
  conversation_id: 'conversation-1',
  comment_text: COMMENT.commentText,
  status: 'analyzing'
};
const CONVERSATION = { id: 'conversation-1' };

describe('Comment Agent analysis failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runWithContext.mockImplementation((_context, callback) => callback());
    buildCommentConversationContext.mockResolvedValue({
      settings: { autonomy_mode: 'autonomous' },
      postContext: { postTitle: '', postCaption: '' },
      recentAiReplies: []
    });
    retrieveBusinessKnowledge.mockResolvedValue({
      sources: [],
      factsBlock: '',
      hasRelevantCoverage: false,
      contradictions: [],
      staleWarnings: []
    });
    analyzeAndDraftCommentReply.mockResolvedValue({
      ok: false,
      aiError: true,
      error: 'provider request failed',
      requestId: 'request-1',
      provider: 'mock',
      model: 'mock-model',
      analysis: {
        intent: 'unknown',
        sentiment: 'neutral',
        language: 'en',
        confidence: 0,
        knowledge_sources: [],
        knowledge_gaps: ['ai_analysis_unavailable'],
        suggested_response: '',
        escalation_reason: 'AI analysis unavailable',
        lead_signals: { interested: false, qualifier_reason: null, suggested_score: 0 }
      }
    });
    execute.mockResolvedValue({ rowCount: 1 });
    let existing = null;
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM social_comments WHERE workspace_id')) return existing;
      if (sql.includes('SELECT event_type FROM comment_events')) {
        return existing?.status === 'failed' ? { event_type: 'analysis_failed' } : null;
      }
      if (sql.includes('ARRAY_AGG(provider_reply_id)')) return { ids: [] };
      if (sql.includes('SELECT * FROM comment_conversations WHERE id =')) return CONVERSATION;
      if (sql.includes('SELECT * FROM comment_conversations WHERE workspace_id')) return null;
      if (sql.includes('INSERT INTO comment_conversations')) return CONVERSATION;
      if (sql.includes('INSERT INTO social_comments')) return STORED_COMMENT;
      if (sql.includes("SET status = 'failed'")) {
        existing = { ...STORED_COMMENT, status: 'failed' };
        return existing;
      }
      if (sql.includes("SET status = 'analyzing'")) return STORED_COMMENT;
      return null;
    });
  });

  it('fails visibly, records the failed stage, and never saves or publishes a synthetic reply', async () => {
    await expect(commentProcessor.ingestAndProcessComment({
      workspaceId: WORKSPACE_ID,
      channel: CHANNEL,
      normalizedComment: COMMENT,
      autoExecute: true
    })).rejects.toMatchObject({ statusCode: 502, code: 'COMMENT_ANALYSIS_UNAVAILABLE' });

    expect(execute.mock.calls.some(([sql]) =>
      sql.includes("VALUES ($1, $2, 'analysis_failed'")
    )).toBe(true);
    expect(queryOne.mock.calls.some(([sql]) => sql.includes('INSERT INTO comment_analysis'))).toBe(false);
    expect(queryOne.mock.calls.some(([sql]) => sql.includes('INSERT INTO comment_reply_drafts'))).toBe(false);
  });

  it('retries a previously failed analysis on the next delivery of the same platform comment', async () => {
    await expect(commentProcessor.ingestAndProcessComment({
      workspaceId: WORKSPACE_ID,
      channel: CHANNEL,
      normalizedComment: COMMENT
    })).rejects.toMatchObject({ code: 'COMMENT_ANALYSIS_UNAVAILABLE' });

    await expect(commentProcessor.ingestAndProcessComment({
      workspaceId: WORKSPACE_ID,
      channel: CHANNEL,
      normalizedComment: COMMENT
    })).rejects.toMatchObject({ code: 'COMMENT_ANALYSIS_UNAVAILABLE' });

    expect(analyzeAndDraftCommentReply).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.some(([sql, params]) =>
      sql.includes('INSERT INTO comment_events') && params[2] === 'analysis_retry_started'
    )).toBe(true);
  });
});
