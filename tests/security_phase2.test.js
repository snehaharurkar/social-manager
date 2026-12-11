const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { setSetting, DEFAULT_WORKSPACE_ID } = require('../server/db');
const { createApp } = require('../server/index');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const {
  LOCAL_UPLOADS_DIR,
  resolveSafeContainedPath,
  createSignedAssetUrl
} = require('../server/services/pathSecurity');
const { buildComposerAttachments } = require('../server/services/emailProviders');
const { resolveUploadPath } = require('../server/services/telegram');
const { publishPostViaUplika } = require('../server/services/uplika');
const { safeFetch, assertSafeTargetUrl } = require('../server/services/ssrfGuard');
const { createRateLimiter, consumeBudgetQuota, clearRateLimitBuckets } = require('../server/middleware/security');

describe('Phase 2.0 Security Remediation Regression Suite', () => {
  let app;
  let adminToken;
  let defaultWsId;
  let workspaceBId;
  let workspaceBToken;
  let operatorToken;
  const createdFilesToCleanup = [];

  beforeAll(async () => {
    await resetTestDatabase();
    app = createApp();

    // 1. Concurrent atomic /api/auth/setup race test on fresh database
    const setupPromises = Array.from({ length: 5 }, (_, idx) =>
      request(app)
        .post('/api/auth/setup')
        .send({ username: idx === 0 ? 'admin' : `admin_${idx}`, password: 'AdminPassword123!', displayName: 'Race Admin' })
    );
    const setupResults = await Promise.all(setupPromises);
    const createdResponses = setupResults.filter((r) => r.status === 201);
    const rejectedResponses = setupResults.filter((r) => r.status === 403);
    expect(createdResponses).toHaveLength(1);
    expect(rejectedResponses).toHaveLength(4);

    const userCount = await queryOne('SELECT COUNT(*)::int AS c FROM auth_users');
    expect(userCount.c).toBe(1);

    adminToken = createdResponses[0].body.token;
    defaultWsId = createdResponses[0].body.user.workspaceId || DEFAULT_WORKSPACE_ID;

    // 2. Create an operator user in Workspace A
    const opCreate = await request(app)
      .post('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'sec_operator', password: 'OperatorPassword123!', displayName: 'Sec Operator', role: 'operator' });
    expect([200, 201]).toContain(opCreate.status);

    const opLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'sec_operator', password: 'OperatorPassword123!' });
    expect(opLogin.status).toBe(200);
    operatorToken = opLogin.body.token;

    // 3. Create Workspace B
    const wsBRes = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Security Tenant B', slug: `sec-tenant-b-${Date.now()}` });
    expect([200, 201]).toContain(wsBRes.status);
    workspaceBId = wsBRes.body.workspace.id;

    const swB = await request(app)
      .post(`/api/auth/workspaces/${workspaceBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(swB.status).toBe(200);
    workspaceBToken = swB.body.token;
  });

  afterAll(async () => {
    for (const target of createdFilesToCleanup) {
      try {
        if (fs.existsSync(target)) {
          const st = fs.lstatSync(target);
          if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(target, { recursive: true, force: true });
          else fs.unlinkSync(target);
        }
      } catch {}
    }
    await closePool();
  });

  describe('1. Arbitrary Filesystem Access, Path Traversal & Symlink Escapes', () => {
    it('rejects arbitrary localPath in email buildComposerAttachments and traversal in Calling/Email CSV endpoints', async () => {
      await expect(
        buildComposerAttachments([{ localPath: path.resolve(__dirname, '../.env'), filename: 'env.txt' }], defaultWsId)
      ).rejects.toThrow(/access denied|escapes/i);

      await expect(
        buildComposerAttachments([{ localPath: '../../package.json', filename: 'pkg.json' }], defaultWsId)
      ).rejects.toThrow(/access denied|escapes/i);

      await expect(
        publishPostViaUplika('dummy_key', {
          caption: 'test',
          mediaUrl: path.resolve(__dirname, '../.env'),
          connectionId: 'conn_1',
          workspaceId: defaultWsId
        })
      ).rejects.toThrow(/unauthorized|rejected|denied|failed/i);

      await expect(
        resolveUploadPath(path.resolve(__dirname, '../.env'), defaultWsId)
      ).rejects.toThrow(/unauthorized|rejected|denied/i);

      const callingTraversal = await request(app)
        .post('/api/calling/apply-mapping')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ filePath: '../../.env', mapping: {} });
      expect(callingTraversal.status).toBe(400);

      const emailImportTraversal = await request(app)
        .post('/api/email/contacts/import')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ filePath: '../../package.json', mapping: {} });
      expect(emailImportTraversal.status).toBe(400);
    });

    it('supports legitimate workspace-scoped spreadsheet upload & re-mapping without leaking disk paths', async () => {
      const csvBuffer = Buffer.from('Name,Phone,Email\nAlice,+15550101234,alice@example.com\n', 'utf8');
      const uploadSheet = await request(app)
        .post('/api/calling/upload-sheet')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('sheet', csvBuffer, { filename: 'leads.csv', contentType: 'text/csv' });

      expect(uploadSheet.status).toBe(200);
      expect(uploadSheet.body.filePath).toBeTruthy();
      expect(path.isAbsolute(uploadSheet.body.filePath)).toBe(false);

      const applyMapping = await request(app)
        .post('/api/calling/apply-mapping')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ filePath: uploadSheet.body.filePath, mapping: { name: 'Name', phone: 'Phone' } });
      expect(applyMapping.status).toBe(200);
      expect(applyMapping.body.totalRows).toBe(1);

      // Workspace B cannot access Workspace A's uploaded sheet
      const crossWsMapping = await request(app)
        .post('/api/calling/apply-mapping')
        .set('Authorization', `Bearer ${workspaceBToken}`)
        .send({ filePath: uploadSheet.body.filePath, mapping: {} });
      expect(crossWsMapping.status).toBe(400);
    });

    it('blocks symlink / junction escapes inside uploads directory', () => {
      const junctionPath = path.join(LOCAL_UPLOADS_DIR, `sec_symlink_escape_${Date.now()}`);
      const outsideDir = path.resolve(__dirname, '../server');
      createdFilesToCleanup.push(junctionPath);

      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkCreated = true;
      } catch {}

      if (symlinkCreated) {
        expect(() => resolveSafeContainedPath(path.basename(junctionPath) + '/index.js', LOCAL_UPLOADS_DIR)).toThrow(
          /symlink|escapes|denied/i
        );
      }

      expect(() => resolveSafeContainedPath('../.env', LOCAL_UPLOADS_DIR, { mustExist: false })).toThrow(/escapes/i);
      expect(() => resolveSafeContainedPath('file\0.png', LOCAL_UPLOADS_DIR, { mustExist: false })).toThrow(/null byte/i);
    });
  });

  describe('2. Authenticated Media Storage & Disabled Public /uploads', () => {
    it('blocks direct unauthenticated /uploads requests with 401 and protects assets across workspaces', async () => {
      const directStatic = await request(app).get('/uploads/nonexistent-or-secret.png');
      expect(directStatic.status).toBe(401);

      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex'
      );
      const uploadRes = await request(app)
        .post('/api/upload')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('media', pngBytes, { filename: 'priv.png', contentType: 'image/png' });

      expect(uploadRes.status).toBe(200);
      expect(uploadRes.body.file.localPath).toBeUndefined();
      expect(uploadRes.body.file.url).toMatch(/^\/api\/upload\/assets\//);
      const assetId = uploadRes.body.file.id;
      createdFilesToCleanup.push(path.join(LOCAL_UPLOADS_DIR, uploadRes.body.file.filename));

      // Workspace B denied
      const wsBDenied = await request(app)
        .get(`/api/upload/assets/${assetId}`)
        .set('Authorization', `Bearer ${workspaceBToken}`);
      expect(wsBDenied.status).toBe(404);

      // Valid signed URL works without Bearer header, tampered signature returns 401
      const signedPath = createSignedAssetUrl(assetId, defaultWsId, 300);
      const signedOk = await request(app).get(signedPath);
      expect(signedOk.status).toBe(200);

      const tamperedSig = signedPath.replace(/sig=[0-9a-f]+/, `sig=${'f'.repeat(64)}`);
      const tamperedRes = await request(app).get(tamperedSig);
      expect(tamperedRes.status).toBe(401);

      // Email attachment upload no longer exposes raw localPath
      const emailAtt = await request(app)
        .post('/api/email/upload-attachment')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', Buffer.from('hello attachment', 'utf8'), { filename: 'note.txt', contentType: 'text/plain' });
      expect(emailAtt.status).toBe(200);
      expect(emailAtt.body.attachment.localPath).toBeUndefined();
      expect(emailAtt.body.attachment.assetId).toBeTruthy();
    });
  });

  describe('3. SSRF, DNS Rebinding, Redirects & Trusted Internal Hosts', () => {
    it('blocks private, loopback, metadata IPs/URLs, DNS rebinding, and malicious redirects', async () => {
      await expect(assertSafeTargetUrl('http://127.0.0.1:5432/')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('http://10.0.0.1/admin')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('http://[::1]/')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('http://[::ffff:127.0.0.1]/')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('http://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow(/ssrf blocked/i);
      await expect(assertSafeTargetUrl('file:///etc/passwd')).rejects.toThrow(/ssrf blocked/i);

      // DNS rebinding simulation (domain resolves to 127.0.0.1)
      await expect(
        safeFetch(
          'https://rebind.attacker.example/v1/models',
          {},
          {
            dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
            fetchImpl: async () => new Response('should not run', { status: 200 })
          }
        )
      ).rejects.toThrow(/ssrf blocked/i);

      // Malicious redirect from public IP -> AWS metadata IP
      await expect(
        safeFetch(
          'https://redirector.example/start',
          {},
          {
            dnsLookupFn: async (host) => {
              if (host === 'redirector.example') return [{ address: '93.184.216.34', family: 4 }];
              return [{ address: '169.254.169.254', family: 4 }];
            },
            fetchImpl: async (url) => {
              if (String(url).includes('redirector.example')) {
                return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
              }
              return new Response('leaked-metadata', { status: 200 });
            }
          }
        )
      ).rejects.toThrow(/ssrf blocked/i);

      // Endpoint-level checks: settings AI_BASE_URL & email SMTP host
      const ssrfSettingsRes = await request(app)
        .post('/api/settings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ AI_BASE_URL: 'http://169.254.169.254/latest' });
      expect(ssrfSettingsRes.status).toBe(400);

      const ssrfSmtpRes = await request(app)
        .post('/api/email/accounts/smtp')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          email_address: 'bot@example.com',
          smtp_host: '127.0.0.1',
          smtp_port: 25,
          smtp_user: 'user',
          smtp_pass: 'pass',
          verify: false
        });
      expect(ssrfSmtpRes.status).toBe(400);

      const ssrfOmniRes = await request(app)
        .post('/api/calling/providers/omnidimension/config')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ baseUrl: 'http://10.0.0.5:8080' });
      expect(ssrfOmniRes.status).toBe(400);
    });

    it('allows explicit admin TRUSTED_INTERNAL_HOSTS while still blocking cloud metadata', async () => {
      const saveTrusted = await request(app)
        .post('/api/settings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          TRUSTED_INTERNAL_HOSTS: '127.0.0.1,localhost',
          AI_BASE_URL: 'http://127.0.0.1:11434/v1'
        });
      expect(saveTrusted.status).toBe(200);

      // Cloud metadata stays blocked even with allowlist
      await expect(
        assertSafeTargetUrl('http://169.254.169.254/latest/meta-data/', { workspaceId: defaultWsId })
      ).rejects.toThrow(/ssrf blocked/i);

      // Clean up
      await request(app)
        .post('/api/settings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ TRUSTED_INTERNAL_HOSTS: '', AI_BASE_URL: 'https://api.openai.com/v1' });
    });
  });

  describe('4. Fine-Grained RBAC, Role Permissions JSONB & API Key Scopes', () => {
    it('restricts credential/provider/settings mutations from operator while keeping daily workflows enabled', async () => {
      const checks = [
        request(app).post('/api/calling/providers/vapi/config').set('Authorization', `Bearer ${operatorToken}`).send({ apiKey: 'evil' }),
        request(app).post('/api/calling/providers/active').set('Authorization', `Bearer ${operatorToken}`).send({ provider: 'retell' }),
        request(app).post('/api/whatsapp/accounts').set('Authorization', `Bearer ${operatorToken}`).send({ account_name: 'Hacked' }),
        request(app).post('/api/email/accounts/smtp').set('Authorization', `Bearer ${operatorToken}`).send({ email_address: 'a@b.com', smtp_host: 'smtp.example.com', smtp_user: 'u', smtp_pass: 'p', verify: false }),
        request(app).get('/api/settings').set('Authorization', `Bearer ${operatorToken}`),
        request(app).get('/api/settings/backups').set('Authorization', `Bearer ${operatorToken}`)
      ];
      const responses = await Promise.all(checks);
      for (const r of responses) {
        expect(r.status).toBe(403);
      }

      // Operator CAN perform daily workflow reads/writes
      const opPosts = await request(app).get('/api/posts').set('Authorization', `Bearer ${operatorToken}`);
      expect(opPosts.status).toBe(200);
    });

    it('enforces api_keys.scopes intersection and runtime roles.permissions evaluation', async () => {
      const keyRes = await request(app)
        .post('/api/auth/api-keys')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Content Only Key', role: 'admin', scopes: ['write:content', 'read:content'] });
      expect(keyRes.status).toBe(201);
      const scopedKey = keyRes.body.apiKey.rawKey;

      const allowedContent = await request(app).get('/api/posts').set('X-API-Key', scopedKey);
      expect(allowedContent.status).toBe(200);

      const deniedCalling = await request(app).get('/api/calling/leads').set('X-API-Key', scopedKey);
      expect(deniedCalling.status).toBe(403);

      const deniedSettings = await request(app).get('/api/settings').set('X-API-Key', scopedKey);
      expect(deniedSettings.status).toBe(403);

      // Runtime evaluation of roles.permissions JSONB
      const origRole = await queryOne("SELECT permissions FROM roles WHERE name = 'operator'");
      try {
        await execute(
          "UPDATE roles SET permissions = $1::jsonb WHERE name = 'operator'",
          [JSON.stringify(['read:*'])]
        );
        const blockedPost = await request(app)
          .post('/api/posts')
          .set('Authorization', `Bearer ${operatorToken}`)
          .send({ content: 'Blocked by runtime permission edit' });
        expect(blockedPost.status).toBe(403);
      } finally {
        await execute(
          "UPDATE roles SET permissions = $1::jsonb WHERE name = 'operator'",
          [JSON.stringify(origRole.permissions)]
        );
      }
    });
  });

  describe('5. Multi-Tenant Calling Webhook & Backup Isolation', () => {
    it('resolves calling webhook secret strictly from owning call workspace and rejects cross-workspace spoofing', async () => {
      await setSetting('VAPI_WEBHOOK_SECRET', 'secret-ws-alpha', defaultWsId);
      await setSetting('VAPI_WEBHOOK_SECRET', 'secret-ws-beta', workspaceBId);

      const callId = `vapi_isolated_${Date.now()}`;
      await execute(
        `INSERT INTO calling_leads (workspace_id, name, phone_number, external_call_id, call_status)
         VALUES ($1, 'Alpha Lead', '+15551234567', $2, 'queued')`,
        [defaultWsId, callId]
      );

      const spoofedAttempt = await request(app)
        .post('/api/calling/webhook/vapi')
        .set('x-vapi-secret', 'secret-ws-beta')
        .send({ event_id: `ev_spoof_${Date.now()}`, message: { type: 'status-update', call: { id: callId } } });
      expect(spoofedAttempt.status).toBe(401);

      const validAttempt = await request(app)
        .post('/api/calling/webhook/vapi')
        .set('x-vapi-secret', 'secret-ws-alpha')
        .send({ event_id: `ev_ok_${Date.now()}`, message: { type: 'status-update', call: { id: callId } } });
      expect(validAttempt.status).toBe(200);
      expect(validAttempt.body.queued).toBe(true);
    });

    it('isolates backup creation, listing, and verification by workspace', async () => {
      const backupRes = await request(app)
        .post('/api/settings/backup')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(backupRes.status).toBe(200);
      const wsABackupFile = backupRes.body.backupFile;
      createdFilesToCleanup.push(path.join(__dirname, '../data/backups', defaultWsId, wsABackupFile));

      const wsAList = await request(app).get('/api/settings/backups').set('Authorization', `Bearer ${adminToken}`);
      expect(wsAList.status).toBe(200);
      expect(wsAList.body.backups.some((b) => b.filename === wsABackupFile)).toBe(true);

      const wsBList = await request(app).get('/api/settings/backups').set('Authorization', `Bearer ${workspaceBToken}`);
      expect(wsBList.status).toBe(200);
      expect(wsBList.body.backups.some((b) => b.filename === wsABackupFile)).toBe(false);

      const wsBVerifyOther = await request(app)
        .post('/api/settings/backup/verify')
        .set('Authorization', `Bearer ${workspaceBToken}`)
        .send({ filename: wsABackupFile });
      expect([403, 404]).toContain(wsBVerifyOther.status);

      const wsBVerifyTraversal = await request(app)
        .post('/api/settings/backup/verify')
        .set('Authorization', `Bearer ${workspaceBToken}`)
        .send({ filename: `../${defaultWsId}/${wsABackupFile}` });
      expect(wsBVerifyTraversal.status).toBe(403);
    });
  });

  describe('6. Persistent PostgreSQL Rate Limiting & Budget Quotas', () => {
    it('enforces shared limits across independent limiter instances and autonomous budget quotas', async () => {
      await clearRateLimitBuckets('persist_test');

      const express = require('express');
      const miniAppA = express();
      miniAppA.use((req, _res, next) => { req.user = { id: 'u1', workspaceId: defaultWsId }; next(); });
      miniAppA.get('/ping', createRateLimiter({ name: 'persist_test', windowMs: 60_000, maxRequests: 2 }), (_req, res) => res.json({ ok: true }));

      const miniAppB = express();
      miniAppB.use((req, _res, next) => { req.user = { id: 'u1', workspaceId: defaultWsId }; next(); });
      miniAppB.get('/ping', createRateLimiter({ name: 'persist_test', windowMs: 60_000, maxRequests: 2 }), (_req, res) => res.json({ ok: true }));

      expect((await request(miniAppA).get('/ping')).status).toBe(200);
      expect((await request(miniAppB).get('/ping')).status).toBe(200);
      const blocked = await request(miniAppB).get('/ping');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeTruthy();

      const q1 = await consumeBudgetQuota({ workspaceId: defaultWsId, scope: 'autonomous_execution', maxUnits: 5, cost: 3 });
      expect(q1.allowed).toBe(true);
      expect(q1.remaining).toBe(2);

      const q2 = await consumeBudgetQuota({ workspaceId: defaultWsId, scope: 'autonomous_execution', maxUnits: 5, cost: 3 });
      expect(q2.allowed).toBe(false);
    });
  });
});
