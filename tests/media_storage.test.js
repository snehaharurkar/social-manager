const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { queryOne, closePool } = require('../server/config/postgres');
const { LOCAL_UPLOADS_DIR } = require('../server/services/mediaStorage');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

describe('Workspace-Scoped Media Storage Abstraction', () => {
  let app;
  let adminToken;
  let uploadedAssetId;
  let uploadedFilename;
  let tempSampleFile;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;

    tempSampleFile = path.join(__dirname, 'sample-upload-image.png');
    // Minimal 1x1 PNG binary
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    fs.writeFileSync(tempSampleFile, pngBytes);
  });

  afterAll(async () => {
    if (tempSampleFile && fs.existsSync(tempSampleFile)) {
      fs.unlinkSync(tempSampleFile);
    }
    if (uploadedFilename) {
      const target = path.join(LOCAL_UPLOADS_DIR, uploadedFilename);
      if (fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch {}
      }
    }
    await closePool();
  });

  it('uploads image media to storage driver, records metadata in PG media_assets, and serves authenticated downloads', async () => {
    const uploadRes = await request(app)
      .post('/api/upload')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('media', tempSampleFile);

    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.success).toBe(true);
    expect(uploadRes.body.file.id).toBeTruthy();
    expect(uploadRes.body.file.storageDriver).toBe('local');
    expect(uploadRes.body.file.mediaType).toBe('image');

    uploadedAssetId = uploadRes.body.file.id;
    uploadedFilename = uploadRes.body.file.filename;

    const dbAsset = await queryOne('SELECT * FROM media_assets WHERE id = $1', [uploadedAssetId]);
    expect(dbAsset).toBeTruthy();
    expect(dbAsset.sha256).toHaveLength(64);
    expect(dbAsset.storage_driver).toBe('local');

    // Authenticated download inside same workspace works
    const downloadRes = await request(app)
      .get(`/api/upload/assets/${uploadedAssetId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(downloadRes.status).toBe(200);

    // Unauthenticated access blocked
    const unauthDownload = await request(app).get(`/api/upload/assets/${uploadedAssetId}`);
    expect(unauthDownload.status).toBe(401);
  });

  it('prevents cross-workspace asset access and rejects disallowed file extensions', async () => {
    // Reject disallowed executable extension
    const exeRes = await request(app)
      .post('/api/upload')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('media', Buffer.from('malicious'), { filename: 'payload.exe', contentType: 'application/octet-stream' });
    expect([400, 500]).toContain(exeRes.status);

    // Create second workspace and switch -> confirm asset in WS-1 returns 404
    const ws2Res = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Media Tenant B', slug: 'media-tenant-b' });
    expect([200, 201]).toContain(ws2Res.status);
    const switchRes = await request(app)
      .post(`/api/auth/workspaces/${ws2Res.body.workspace.id}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    const ws2Token = switchRes.body.token || adminToken;

    const crossDownload = await request(app)
      .get(`/api/upload/assets/${uploadedAssetId}`)
      .set('Authorization', `Bearer ${ws2Token}`);
    expect(crossDownload.status).toBe(404);
  });
});
