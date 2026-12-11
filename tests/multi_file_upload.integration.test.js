const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { LOCAL_UPLOADS_DIR, deleteWorkspaceMedia } = require('../server/services/mediaStorage');
const { planTelegramMediaBatches, normalizeTelegramMediaItems } = require('../server/services/telegram');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

describe('Universal Multi-File Upload & Processing Suite', () => {
  let app;
  let adminToken;
  let workspaceId;
  const createdAssets = [];
  const tempFiles = [];

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );

  function makeTempFile(name, content) {
    const filePath = path.join(__dirname, name);
    fs.writeFileSync(filePath, content);
    tempFiles.push(filePath);
    return filePath;
  }

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;
  });

  afterAll(async () => {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
    for (const assetId of createdAssets) {
      await deleteWorkspaceMedia(assetId, workspaceId).catch(() => {});
    }
    await closePool();
  });

  it('POST /api/upload/batch uploads multiple images and preserves POST /api/upload single-file compatibility', async () => {
    const f1 = makeTempFile('batch-a.png', pngBytes);
    const f2 = makeTempFile('batch-b.png', pngBytes);
    const f3 = makeTempFile('batch-notes.txt', 'SocialManager release notes');

    const batchRes = await request(app)
      .post('/api/upload/batch')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', f1)
      .attach('files', f2)
      .attach('files', f3);

    expect(batchRes.status).toBe(200);
    expect(batchRes.body.success).toBe(true);
    expect(batchRes.body.summary).toEqual({ total: 3, succeeded: 3, failed: 0 });
    expect(batchRes.body.files).toHaveLength(3);

    for (const f of batchRes.body.files) {
      createdAssets.push(f.id);
      const dbRow = await queryOne('SELECT * FROM media_assets WHERE id = $1 AND workspace_id = $2', [f.id, workspaceId]);
      expect(dbRow).toBeTruthy();
      expect(dbRow.original_name).toBe(f.originalName);
      const localPath = path.join(LOCAL_UPLOADS_DIR, path.basename(f.filename));
      if (fs.existsSync(localPath)) {
        // verify physical asset exists
        expect(fs.statSync(localPath).size).toBeGreaterThan(0);
      }
    }

    // Legacy single-file POST /api/upload still returns `{ success, file }`
    const singleRes = await request(app)
      .post('/api/upload')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('media', f1);
    expect(singleRes.status).toBe(200);
    expect(singleRes.body.success).toBe(true);
    expect(singleRes.body.file?.url).toBeTruthy();
    createdAssets.push(singleRes.body.file.id);
  });

  it('POST /api/email/upload-attachments stores multiple email attachments independently', async () => {
    const a1 = makeTempFile('email-att-1.png', pngBytes);
    const a2 = makeTempFile('email-att-2.txt', 'Contract summary');

    const res = await request(app)
      .post('/api/email/upload-attachments')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', a1)
      .attach('files', a2);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.attachments).toHaveLength(2);
    expect(res.body.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    for (const att of res.body.attachments) {
      if (att.id) createdAssets.push(att.id);
    }
  });

  it('POST /api/email/contacts/import/batch imports multiple CSV files with auto-detected columns', async () => {
    const csv1 = makeTempFile(
      'email-contacts-1.csv',
      'Full Name,Email Address,Company\nAlice One,alice.multi@example.com,Acme\n'
    );
    const csv2 = makeTempFile(
      'email-contacts-2.csv',
      'Name,Email,Phone\nBob Two,bob.multi@example.com,555-0102\n'
    );

    const res = await request(app)
      .post('/api/email/contacts/import/batch')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', csv1)
      .attach('files', csv2);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(res.body.fileResults).toHaveLength(2);
    expect(res.body.created).toBeGreaterThanOrEqual(2);

    const rows = await query(
      "SELECT email FROM email_contacts WHERE workspace_id = $1 AND email IN ('alice.multi@example.com', 'bob.multi@example.com')",
      [workspaceId]
    );
    expect(rows).toHaveLength(2);
  });

  it('POST /api/whatsapp/contacts/import imports multiple CSV sheets while keeping single-file field compatible', async () => {
    const wa1 = makeTempFile('wa-1.csv', 'name,phone\nRiya,+919800011111\n');
    const wa2 = makeTempFile('wa-2.csv', 'name,phone\nKaran,+919800022222\n');

    const res = await request(app)
      .post('/api/whatsapp/contacts/import')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', wa1)
      .attach('files', wa2);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(res.body.imported).toBe(2);
    expect(res.body.fileResults).toHaveLength(2);
  });

  it('POST /api/calling/upload-sheets inspects multiple lead spreadsheets and merges results cleanly', async () => {
    const c1 = makeTempFile('call-1.csv', 'Name,Phone,Notes\nLead A,+14155550101,Interested\n');
    const c2 = makeTempFile('call-2.csv', 'Name,Phone,Notes\nLead B,+14155550102,Follow up\n');

    const res = await request(app)
      .post('/api/calling/upload-sheets')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('sheets', c1)
      .attach('sheets', c2);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(res.body.sheets).toHaveLength(2);
    expect(res.body.sheets[0].fileName).toBe('call-1.csv');
    expect(res.body.sheets[1].fileName).toBe('call-2.csv');
  });

  it('POST /api/knowledge/documents supports bulk ingestion of PNG images alongside TXT/MD documents', async () => {
    const res = await request(app)
      .post('/api/knowledge/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', pngBytes, { filename: 'product-diagram.png', contentType: 'image/png' })
      .attach('files', Buffer.from('# FAQ\nPricing starts at $29/mo.', 'utf8'), { filename: 'faq.md', contentType: 'text/markdown' })
      .attach('files', Buffer.from('Support hours: 9am-6pm UTC.', 'utf8'), { filename: 'hours.txt', contentType: 'text/plain' });

    expect(res.status).toBe(202);
    expect(res.body.success).toBe(true);
    expect(res.body.batch.sources).toHaveLength(3);
    const names = res.body.batch.sources.map((s) => s.sourceName);
    expect(names).toEqual(['product-diagram.png', 'faq.md', 'hours.txt']);

    for (const s of res.body.batch.sources) {
      const dbSource = await queryOne('SELECT media_asset_id FROM knowledge_sources WHERE id = $1', [s.id]);
      if (dbSource?.media_asset_id) createdAssets.push(dbSource.media_asset_id);
    }
  });

  it('Telegram planTelegramMediaBatches enforces photo/video vs document separation and 10-item album cap', () => {
    // 1. Photos + videos combine into one media_group
    const visualItems = normalizeTelegramMediaItems([
      { url: '/uploads/p1.png' },
      { url: '/uploads/v1.mp4' },
      { url: '/uploads/p2.jpg' }
    ]);
    const visualPlan = planTelegramMediaBatches(visualItems);
    expect(visualPlan.hasMixedDocumentAndVisual).toBe(false);
    expect(visualPlan.warnings).toHaveLength(0);
    expect(visualPlan.batches).toHaveLength(1);
    expect(visualPlan.batches[0].kind).toBe('media_group');
    expect(visualPlan.batches[0].items).toHaveLength(3);

    // 2. Photos + documents CANNOT share one sendMediaGroup -> split cleanly + warn
    const mixedItems = normalizeTelegramMediaItems([
      { url: '/uploads/p1.png' },
      { url: '/uploads/p2.jpg' },
      { url: '/uploads/doc1.pdf' },
      { url: '/uploads/doc2.pdf' }
    ]);
    const mixedPlan = planTelegramMediaBatches(mixedItems);
    expect(mixedPlan.hasMixedDocumentAndVisual).toBe(true);
    expect(mixedPlan.warnings[0]).toContain('does not allow mixing documents with photos or videos');
    expect(mixedPlan.batches).toHaveLength(2);
    expect(mixedPlan.batches[0].mediaGroupType).toBe('visual');
    expect(mixedPlan.batches[0].items).toHaveLength(2);
    expect(mixedPlan.batches[1].mediaGroupType).toBe('document');
    expect(mixedPlan.batches[1].items).toHaveLength(2);

    // 3. > 10 items chunked across groups (max 10 per group)
    const manyPhotos = Array.from({ length: 12 }, (_, i) => ({ url: `/uploads/img_${i}.png`, type: 'photo' }));
    const chunkPlan = planTelegramMediaBatches(manyPhotos);
    expect(chunkPlan.batches).toHaveLength(2);
    expect(chunkPlan.batches[0].items).toHaveLength(10);
    expect(chunkPlan.batches[1].items).toHaveLength(2);
    expect(chunkPlan.warnings.some((w) => w.includes('at most 10 items'))).toBe(true);
  });

  it('Content & Publishing enforces platform media-count limits (YouTube=1 video, Instagram Meta=2..10 Carousel, Uplika=1)', async () => {
    const chYt = `yt_multi_test_${Date.now()}`;
    const chIgMeta = `ig_meta_multi_test_${Date.now()}`;
    const chIgUplika = `ig_uplika_multi_test_${Date.now()}`;

    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, metadata, status)
       VALUES
         ($1, $4, 'youtube', 'UC_test', 'YouTube Test', 'tok', '{}', 'active'),
         ($2, $4, 'instagram', '178414_test', 'IG Direct', 'tok', '{}', 'active'),
         ($3, $4, 'instagram', 'uplika_test', 'IG Uplika', 'tok', '{"provider":"uplika"}', 'active')`,
      [chYt, chIgMeta, chIgUplika, workspaceId]
    );

    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    // YouTube rejects >1 video
    const ytReject = await request(app)
      .post('/api/posts/multi')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_ids: [chYt],
        title: 'Two videos',
        content: 'Should fail',
        media_items: [
          { url: '/uploads/a.mp4', media_type: 'video' },
          { url: '/uploads/b.mp4', media_type: 'video' }
        ],
        scheduled_at: futureIso,
        action: 'schedule'
      });
    expect(ytReject.status).toBe(400);
    expect(ytReject.body.error).toContain('supports only 1 video file');

    // Instagram Uplika rejects >1 item
    const uplikaReject = await request(app)
      .post('/api/posts/multi')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_ids: [chIgUplika],
        content: 'Carousel test',
        media_items: [
          { url: '/uploads/1.png', media_type: 'image' },
          { url: '/uploads/2.png', media_type: 'image' }
        ],
        scheduled_at: futureIso,
        action: 'schedule'
      });
    expect(uplikaReject.status).toBe(400);
    expect(uplikaReject.body.error).toContain('Uplika supports 1 media file');

    // Instagram Meta Business accepts Carousel (2..10 items) cleanly
    const igAccept = await request(app)
      .post('/api/posts/multi')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_ids: [chIgMeta],
        content: 'Multi-image Carousel post',
        media_items: [
          { url: 'https://cdn.example.com/1.jpg', media_type: 'image' },
          { url: 'https://cdn.example.com/2.jpg', media_type: 'image' },
          { url: 'https://cdn.example.com/3.mp4', media_type: 'video' }
        ],
        scheduled_at: futureIso,
        action: 'schedule'
      });
    expect(igAccept.status).toBe(200);
    expect(igAccept.body.success).toBe(true);
    expect(igAccept.body.posts).toHaveLength(1);

    const savedPost = await queryOne('SELECT media_type, media_items_json FROM scheduled_posts WHERE id = $1', [igAccept.body.posts[0].id]);
    expect(savedPost.media_type).toBe('carousel');
    expect(Array.isArray(savedPost.media_items_json)).toBe(true);
    expect(savedPost.media_items_json).toHaveLength(3);
  });
});
