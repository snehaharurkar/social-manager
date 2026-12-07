const crypto = require('node:crypto');
const {
  query,
  queryOne,
  execute
} = require('../../server/config/postgres');
const { listMigrationFiles } = require('../../server/db/migrator');
const { DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { resetTestDatabase } = require('../helpers/testHarness');
const {
  searchKnowledge,
  activateKnowledgeGeneration,
  rollbackKnowledgeGeneration
} = require('../../server/services/knowledge/retrieval');

function uniqueWord() {
  return crypto.randomBytes(12).toString('hex')
    .replace(/[0-9]/g, (digit) => String.fromCharCode(97 + Number(digit)));
}

let secondWorkspaceId;
let whatsappAccountA;
let whatsappAccountB;
let foreignWhatsappAccount;
let emailAccount;
let whatsappScopeA;
let whatsappScopeB;
let foreignWhatsappScope;
let emailScope;
let channelA;
let channelB;
let foreignChannel;
let mediaAssetId;

async function createWorkspace() {
  const id = crypto.randomUUID();
  await execute(
    'INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, $3)',
    [id, `knowledge-${id}`, 'Knowledge test workspace']
  );
  return id;
}

async function createAccountScope({
  workspaceId = DEFAULT_WORKSPACE_ID,
  integration,
  accountId
}) {
  const scope = await queryOne(
    `INSERT INTO knowledge_account_scopes (
       workspace_id, integration, external_account_id
     ) VALUES ($1, $2, $3)
     RETURNING id`,
    [workspaceId, integration, accountId]
  );
  return scope.id;
}

async function createSource({
  workspaceId = DEFAULT_WORKSPACE_ID,
  sourceName = 'Knowledge test source',
  accountScopeId = null,
  channelId = null,
  mediaAssetId = null,
  integrationScope = null,
  ingestionStatus = 'pending',
  isActive = true
} = {}) {
  const id = crypto.randomUUID();
  await execute(
    `INSERT INTO knowledge_sources (
       id, workspace_id, source_type, source_name, account_scope_id, channel_id,
       media_asset_id, integration_scope, ingestion_status, is_active
     ) VALUES ($1, $2, 'file', $3, $4, $5, $6, $7, $8, $9)`,
    [
      id, workspaceId, sourceName, accountScopeId, channelId,
      mediaAssetId, integrationScope, ingestionStatus, isActive
    ]
  );
  return id;
}

async function createGeneration(sourceId, generation, chunks, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  expectedChunkCount = chunks.length,
  finalStatus = 'ready',
  activate = false
} = {}) {
  await execute(
    `INSERT INTO knowledge_source_generations (
       workspace_id, source_id, generation, status, expected_chunk_count
     ) VALUES ($1, $2, $3, 'processing', $4)`,
    [workspaceId, sourceId, generation, expectedChunkCount]
  );

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = typeof chunks[chunkIndex] === 'string'
      ? { content: chunks[chunkIndex] }
      : chunks[chunkIndex];
    await execute(
      `INSERT INTO knowledge_chunks (
         workspace_id, source_id, generation, chunk_index, source_title,
         content, page_number, heading
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        workspaceId,
        sourceId,
        generation,
        chunkIndex,
        chunk.sourceTitle || '',
        chunk.content,
        chunk.pageNumber || null,
        chunk.heading || null
      ]
    );
  }

  if (finalStatus !== 'processing') {
    await execute(
      `UPDATE knowledge_source_generations
       SET status = $1, updated_at = NOW()
       WHERE source_id = $2 AND workspace_id = $3 AND generation = $4`,
      [finalStatus, sourceId, workspaceId, generation]
    );
  }

  if (activate) {
    return activateKnowledgeGeneration({ workspaceId, sourceId, generation });
  }
  return null;
}

async function createMediaAsset(workspaceId = DEFAULT_WORKSPACE_ID) {
  mediaAssetId = crypto.randomUUID();
  await execute(
    `INSERT INTO media_assets (
       id, workspace_id, storage_key, public_url, original_name,
       mime_type, media_type, size_bytes
     ) VALUES ($1, $2, $3, $4, 'knowledge-source.pdf',
               'application/pdf', 'document', 0)`,
    [mediaAssetId, workspaceId, `knowledge/${mediaAssetId}`, `/media/${mediaAssetId}`]
  );
  return mediaAssetId;
}

describe('Knowledge Hub PostgreSQL schema and retrieval', () => {
  beforeAll(async () => {
    await resetTestDatabase();
    secondWorkspaceId = await createWorkspace();

    whatsappAccountA = `wa-${crypto.randomUUID()}`;
    whatsappAccountB = `wa-${crypto.randomUUID()}`;
    foreignWhatsappAccount = `wa-${crypto.randomUUID()}`;
    await execute(
      `INSERT INTO whatsapp_accounts (id, workspace_id, account_name)
       VALUES ($1, $2, 'Knowledge account A'),
              ($3, $2, 'Knowledge account B'),
              ($4, $5, 'Other workspace account')`,
      [whatsappAccountA, DEFAULT_WORKSPACE_ID, whatsappAccountB, foreignWhatsappAccount, secondWorkspaceId]
    );
    whatsappScopeA = await createAccountScope({
      integration: 'whatsapp',
      accountId: whatsappAccountA
    });
    whatsappScopeB = await createAccountScope({
      integration: 'whatsapp',
      accountId: whatsappAccountB
    });
    foreignWhatsappScope = await createAccountScope({
      workspaceId: secondWorkspaceId,
      integration: 'whatsapp',
      accountId: foreignWhatsappAccount
    });

    emailAccount = `email-${crypto.randomUUID()}`;
    await execute(
      `INSERT INTO email_accounts (id, workspace_id, provider, email_address)
       VALUES ($1, $2, 'test', 'knowledge@example.test')`,
      [emailAccount, DEFAULT_WORKSPACE_ID]
    );
    emailScope = await createAccountScope({
      integration: 'email',
      accountId: emailAccount
    });

    channelA = `channel-${crypto.randomUUID()}`;
    channelB = `channel-${crypto.randomUUID()}`;
    foreignChannel = `channel-${crypto.randomUUID()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token)
       VALUES ($1, $2, 'telegram', 'test-a', 'Knowledge channel A', 'test-token'),
              ($3, $2, 'telegram', 'test-b', 'Knowledge channel B', 'test-token'),
              ($4, $5, 'telegram', 'test-foreign', 'Other workspace channel', 'test-token')`,
      [channelA, DEFAULT_WORKSPACE_ID, channelB, foreignChannel, secondWorkspaceId]
    );
  });

  it('creates the simple-config generated vector, weighted headings, and GIN index', async () => {
    const migrations = listMigrationFiles();
    expect(migrations.map((migration) => migration.version)).toContain('011_knowledge_hub');

    const tables = await query(
      `SELECT to_regclass('public.knowledge_ingestion_batches') AS batches,
              to_regclass('public.knowledge_account_scopes') AS account_scopes,
              to_regclass('public.knowledge_sources') AS sources,
              to_regclass('public.knowledge_source_generations') AS generations,
              to_regclass('public.knowledge_chunks') AS chunks`
    );
    expect(tables[0]).toMatchObject({
      batches: 'knowledge_ingestion_batches',
      account_scopes: 'knowledge_account_scopes',
      sources: 'knowledge_sources',
      generations: 'knowledge_source_generations',
      chunks: 'knowledge_chunks'
    });

    const searchIndex = await queryOne(
      `SELECT indexdef
       FROM pg_indexes
       WHERE schemaname = 'public' AND indexname = 'idx_knowledge_chunks_search_vector'`
    );
    expect(searchIndex.indexdef).toContain('USING gin');

    const searchColumn = await queryOne(
      `SELECT is_generated, generation_expression
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'knowledge_chunks'
         AND column_name = 'search_vector'`
    );
    expect(searchColumn.is_generated).toBe('ALWAYS');
    expect(searchColumn.generation_expression).toContain("'simple'::regconfig");
    expect(searchColumn.generation_expression).toContain("setweight");
    expect(searchColumn.generation_expression.toLowerCase()).toContain("coalesce(heading");
  });

  it('uses simple search for multilingual text and ranks title and heading above body', async () => {
    const multilingualWord = `política café ${uniqueWord()}`;
    const multilingualSource = await createSource({ sourceName: 'Spanish source' });
    await createGeneration(
      multilingualSource,
      1,
      [{ content: `${multilingualWord} reembolso` }],
      { activate: true }
    );
    const multilingual = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: multilingualWord,
      integration: 'telegram'
    });
    expect(multilingual.hasRelevantCoverage).toBe(true);
    expect(multilingual.chunks[0].content).toContain('política café');

    const weightedTerm = `manualpolicy ${uniqueWord()}`;
    const titleSource = await createSource({ sourceName: 'Title weight source' });
    const headingSource = await createSource({ sourceName: 'Heading weight source' });
    const bodySource = await createSource({ sourceName: 'Body weight source' });
    await createGeneration(titleSource, 1, [{
      sourceTitle: weightedTerm,
      content: 'body-only text'
    }], { activate: true });
    await createGeneration(headingSource, 1, [{
      heading: weightedTerm,
      content: 'different body text'
    }], { activate: true });
    await createGeneration(bodySource, 1, [{
      content: weightedTerm
    }], { activate: true });

    const weighted = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: weightedTerm,
      integration: 'telegram'
    });
    const scoresBySource = new Map(
      weighted.chunks.map((chunk) => [chunk.sourceId, chunk.relevanceScore])
    );
    expect(scoresBySource.get(titleSource)).toBeGreaterThan(scoresBySource.get(bodySource));
    expect(scoresBySource.get(headingSource)).toBeGreaterThan(scoresBySource.get(bodySource));
  });

  it('retrieves a relevant chunk for a natural-language question containing stop words', async () => {
    const sourceId = await createSource({ sourceName: 'Prompt engineering guide' });
    await createGeneration(sourceId, 1, [{
      content: 'Prompt engineering creates effective instructions for AI systems.'
    }], { activate: true });

    const result = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: 'What is prompt engineering?',
      integration: 'telegram'
    });

    expect(result.hasRelevantCoverage).toBe(true);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0].sourceId).toBe(sourceId);
    expect(result.citations[0].sourceName).toBe('Prompt engineering guide');
    expect(result.chunks[0].content).toContain('effective instructions');
  });

  it('passes real PostgreSQL Knowledge Hub content into Telegram answer generation', async () => {
    const sourceId = await createSource({ sourceName: 'Telegram prompt engineering guide' });
    const documentedFact = 'Prompt engineering creates effective instructions for AI systems.';
    await createGeneration(sourceId, 1, [{ content: documentedFact }], { activate: true });

    const ai = require('../../server/services/ai');
    const generateReply = vi.spyOn(ai, 'generateTelegramChatReply').mockImplementation(async ({ systemPrompt }) => {
      expect(systemPrompt).toContain(documentedFact);
      return {
        reply: 'Prompt engineering creates effective instructions for AI systems.',
        provider: 'mock',
        model: 'mock-model'
      };
    });

    try {
      const { answerTelegramWithAi } = require('../../server/services/telegram');
      const answer = await answerTelegramWithAi(
        'What is prompt engineering?',
        'Customer',
        null,
        channelA,
        DEFAULT_WORKSPACE_ID
      );

      expect(answer.usedFallback).toBe(false);
      expect(answer.answer).toContain('effective instructions for AI systems');
      expect(generateReply).toHaveBeenCalledTimes(1);
    } finally {
      generateReply.mockRestore();
    }
  });

  it('does not return another workspace’s matching knowledge', async () => {
    const phrase = `workspacepolicy ${uniqueWord()}`;
    const localSource = await createSource({ sourceName: 'Workspace local' });
    const foreignSource = await createSource({
      workspaceId: secondWorkspaceId,
      sourceName: 'Other workspace'
    });
    await createGeneration(localSource, 1, [`${phrase} local`], { activate: true });
    await createGeneration(foreignSource, 1, [`${phrase} private`], {
      workspaceId: secondWorkspaceId,
      activate: true
    });

    const result = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'telegram'
    });
    expect(result.chunks.map((chunk) => chunk.sourceId)).toContain(localSource);
    expect(result.chunks.map((chunk) => chunk.sourceId)).not.toContain(foreignSource);

    await expect(execute(
      `INSERT INTO knowledge_chunks (
         workspace_id, source_id, generation, chunk_index, content
       ) VALUES ($1, $2, 1, 0, 'cross workspace chunk')`,
      [DEFAULT_WORKSPACE_ID, foreignSource]
    )).rejects.toThrow();
  });

  it('filters generic account, channel, and integration scopes', async () => {
    const phrase = `scopepolicy ${uniqueWord()}`;
    const shared = await createSource({ sourceName: 'Shared scope' });
    const accountSource = await createSource({
      sourceName: 'WhatsApp account scope',
      accountScopeId: whatsappScopeA
    });
    const otherAccountSource = await createSource({
      sourceName: 'Other WhatsApp account scope',
      accountScopeId: whatsappScopeB
    });
    const emailSource = await createSource({
      sourceName: 'Email account scope',
      accountScopeId: emailScope
    });
    const channelSource = await createSource({
      sourceName: 'Channel scope',
      channelId: channelA
    });
    const otherChannelSource = await createSource({
      sourceName: 'Other channel scope',
      channelId: channelB
    });
    const telegramOnly = await createSource({
      sourceName: 'Telegram-only scope',
      integrationScope: ['telegram']
    });

    for (const sourceId of [
      shared, accountSource, otherAccountSource, emailSource,
      channelSource, otherChannelSource, telegramOnly
    ]) {
      await createGeneration(sourceId, 1, [`${phrase} company handbook`], { activate: true });
    }

    const scoped = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'whatsapp',
      accountId: whatsappAccountA,
      channelId: channelA
    });
    expect(new Set(scoped.chunks.map((chunk) => chunk.sourceId))).toEqual(
      new Set([shared, accountSource, channelSource])
    );

    const workspaceOnly = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'telegram'
    });
    expect(new Set(workspaceOnly.chunks.map((chunk) => chunk.sourceId))).toEqual(
      new Set([shared, telegramOnly])
    );

    const emailScoped = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'email',
      accountId: emailAccount
    });
    expect(emailScoped.chunks.map((chunk) => chunk.sourceId)).toContain(emailSource);
  });

  it('excludes inactive and failed generations and returns empty results when unmatched', async () => {
    const phrase = `inactivepolicy ${uniqueWord()}`;
    const inactive = await createSource({
      sourceName: 'Inactive source',
      isActive: false
    });
    const failed = await createSource({
      sourceName: 'Failed source',
      ingestionStatus: 'failed'
    });
    await createGeneration(inactive, 1, [`${phrase} inactive record`], { activate: true });
    await createGeneration(failed, 1, [`${phrase} failed record`]);

    const result = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'instagram'
    });
    expect(result).toMatchObject({
      chunks: [],
      citations: [],
      hasRelevantCoverage: false
    });

    const noMatches = await searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: `notpresent ${uniqueWord()}`,
      integration: 'instagram'
    });
    expect(noMatches.hasRelevantCoverage).toBe(false);
    expect(noMatches.chunks).toHaveLength(0);
  });

  it('validates account and channel scopes against their workspace and integration', async () => {
    await expect(searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: 'workspacepolicy',
      integration: 'whatsapp',
      accountId: `missing-${crypto.randomUUID()}`
    })).rejects.toThrow('accountId is not valid for this workspace and integration');

    await expect(searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: 'workspacepolicy',
      integration: 'telegram',
      channelId: `missing-${crypto.randomUUID()}`
    })).rejects.toThrow('channelId is not valid for this workspace');

    await expect(searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: 'workspacepolicy',
      integration: 'whatsapp',
      accountId: foreignWhatsappAccount
    })).rejects.toThrow('accountId is not valid for this workspace and integration');

    await expect(searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: 'workspacepolicy',
      integration: 'telegram',
      channelId: foreignChannel
    })).rejects.toThrow('channelId is not valid for this workspace');

    await expect(createSource({
      accountScopeId: foreignWhatsappScope
    })).rejects.toThrow();
  });

  it('references media_assets without copying original file bytes', async () => {
    const assetId = await createMediaAsset();
    const sourceId = await createSource({
      sourceName: 'Uploaded PDF',
      mediaAssetId: assetId
    });
    const source = await queryOne(
      `SELECT media_asset_id
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, DEFAULT_WORKSPACE_ID]
    );
    expect(source.media_asset_id).toBe(assetId);

    await expect(createSource({
      workspaceId: secondWorkspaceId,
      sourceName: 'Cross-workspace asset',
      mediaAssetId: assetId
    })).rejects.toThrow();

    await execute(
      'DELETE FROM media_assets WHERE id = $1 AND workspace_id = $2',
      [assetId, DEFAULT_WORKSPACE_ID]
    );
    const retainedSource = await queryOne(
      `SELECT id, media_asset_id
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, DEFAULT_WORKSPACE_ID]
    );
    expect(retainedSource).toMatchObject({ id: sourceId, media_asset_id: null });
  });

  it('requires complete ready generations and safely preserves or rolls back the active generation', async () => {
    const sourceId = await createSource({ sourceName: 'Versioned source' });
    const phrase = `generationpolicy ${uniqueWord()}`;
    await createGeneration(sourceId, 1, [`${phrase} generation one`], { activate: true });
    await createGeneration(sourceId, 2, [`${phrase} generation two`]);

    const search = () => searchKnowledge({
      workspaceId: DEFAULT_WORKSPACE_ID,
      query: phrase,
      integration: 'telegram'
    });

    expect((await search()).chunks[0]).toMatchObject({
      generation: 1,
      content: expect.stringContaining('generation one')
    });
    await expect(activateKnowledgeGeneration({
      workspaceId: DEFAULT_WORKSPACE_ID,
      sourceId,
      generation: 2
    })).resolves.toMatchObject({
      previousGeneration: 1,
      activeGeneration: 2
    });
    expect((await search()).chunks[0]).toMatchObject({
      generation: 2,
      content: expect.stringContaining('generation two')
    });

    await createGeneration(sourceId, 3, [`${phrase} incomplete`], {
      expectedChunkCount: 2,
      finalStatus: 'processing'
    });
    await expect(activateKnowledgeGeneration({
      workspaceId: DEFAULT_WORKSPACE_ID,
      sourceId,
      generation: 3
    })).rejects.toThrow('not ready');
    await expect(execute(
      `UPDATE knowledge_source_generations
       SET status = 'ready'
       WHERE source_id = $1 AND workspace_id = $2 AND generation = 3`,
      [sourceId, DEFAULT_WORKSPACE_ID]
    )).rejects.toThrow('incomplete');
    expect((await search()).chunks[0].generation).toBe(2);

    await createGeneration(sourceId, 4, [`${phrase} failed ingestion`], {
      finalStatus: 'failed'
    });
    await expect(activateKnowledgeGeneration({
      workspaceId: DEFAULT_WORKSPACE_ID,
      sourceId,
      generation: 4
    })).rejects.toThrow('not ready');
    expect((await search()).chunks[0]).toMatchObject({
      generation: 2,
      content: expect.stringContaining('generation two')
    });

    await expect(rollbackKnowledgeGeneration({
      workspaceId: DEFAULT_WORKSPACE_ID,
      sourceId,
      generation: 1
    })).resolves.toMatchObject({
      previousGeneration: 2,
      activeGeneration: 1
    });
    expect((await search()).chunks[0].generation).toBe(1);

    await expect(rollbackKnowledgeGeneration({
      workspaceId: DEFAULT_WORKSPACE_ID,
      sourceId,
      generation: 2
    })).rejects.toThrow('earlier active generation');

    await expect(execute(
      `INSERT INTO knowledge_chunks (
         workspace_id, source_id, generation, chunk_index, content
       ) VALUES ($1, $2, 1, 1, 'mutation after ready')`,
      [DEFAULT_WORKSPACE_ID, sourceId]
    )).rejects.toThrow('immutable');
  });
});
