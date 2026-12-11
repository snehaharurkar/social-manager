const ai = require('../../server/services/ai');
const runAiTask = vi.spyOn(ai, 'runAiTask');
const { analyzeAndDraftCommentReply } = require('../../server/services/commentAgent/conversationEngine');

const CONTEXT = {
  brand: { name: 'Example' },
  account: { platform: 'youtube', displayName: 'Example channel' },
  settings: { brand_voice: 'Helpful' }
};
const COMMENT = {
  comment_text: 'What does the course cover?',
  author_name: 'Viewer'
};
const KNOWLEDGE = {
  factsBlock: '[Source kb-1]: The course covers Python basics.',
  sources: [],
  hasRelevantCoverage: true,
  contradictions: []
};
const VALID_ANALYSIS = {
  intent: 'course_enquiry',
  sentiment: 'neutral',
  language: 'en',
  confidence: 0.92,
  knowledge_sources: ['Course guide'],
  knowledge_gaps: [],
  suggested_response: 'The course covers Python basics.',
  escalation_reason: null,
  lead_signals: { interested: true, qualifier_reason: 'asked about course content', suggested_score: 75 }
};

describe('Comment Agent semantic analysis runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns structured intent, sentiment, confidence and a grounded suggested response', async () => {
    runAiTask.mockResolvedValue({
      status: 'success',
      requestId: 'analysis-request-1',
      provider: 'mock',
      model: 'mock-model',
      result: VALID_ANALYSIS
    });

    const result = await analyzeAndDraftCommentReply({
      workspaceId: '00000000-0000-4000-8000-000000000001',
      comment: COMMENT,
      context: CONTEXT,
      knowledgeResult: KNOWLEDGE
    });

    expect(result).toMatchObject({
      ok: true,
      analysis: {
        intent: 'course_enquiry',
        sentiment: 'neutral',
        confidence: 0.92,
        suggested_response: 'The course covers Python basics.'
      }
    });
  });

  it('reports provider failures and invalid model output as analysis failures', async () => {
    runAiTask
      .mockResolvedValueOnce({ status: 'error', errors: ['Provider timeout'] })
      .mockResolvedValueOnce({
        status: 'success',
        result: {
          intent: 'course_enquiry',
          sentiment: 'neutral',
          language: 'en',
          confidence: 'not-a-number',
          suggested_response: 'This response should not pass schema validation.'
        }
      });

    const input = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      comment: COMMENT,
      context: CONTEXT,
      knowledgeResult: KNOWLEDGE
    };

    const timeout = await analyzeAndDraftCommentReply(input);
    const invalid = await analyzeAndDraftCommentReply(input);

    expect(timeout).toMatchObject({ ok: false, aiError: true });
    expect(timeout.error).toContain('Provider timeout');
    expect(invalid).toMatchObject({ ok: false, aiError: true });
    expect(invalid.analysis.knowledge_gaps).toContain('ai_analysis_unavailable');
  });
});
