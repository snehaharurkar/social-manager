const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const postgres = require('../server/config/postgres');

const queryOne = vi.spyOn(postgres, 'queryOne');
const ssrfGuard = require('../server/services/ssrfGuard');
const safeFetch = vi.spyOn(ssrfGuard, 'safeFetch');
const pathSecurity = require('../server/services/pathSecurity');
const uplika = require('../server/services/uplika');

const workspaceId = '00000000-0000-4000-8000-000000000001';
const mediaAssetId = '10000000-0000-4000-8000-000000000001';
const uploadDirName = `uplika-test-${crypto.randomBytes(6).toString('hex')}`;
const uploadDir = path.join(pathSecurity.LOCAL_UPLOADS_DIR, uploadDirName);
const mediaPath = path.join(uploadDir, 'image.jpg');
const mediaUrl = `/api/upload/assets/${mediaAssetId}`;

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function setupProvider({ accountStatus = 'active', publishResponse = { id: 'ig-post-42', status: 'published' }, uploadStatus = 200, publishError = null } = {}) {
  const calls = [];
  safeFetch.mockImplementation(async (url, options = {}, fetchOptions = {}) => {
    const requestUrl = String(url);
    calls.push({ url: requestUrl, method: options.method || 'GET', timeoutMs: fetchOptions.timeoutMs });

    if (requestUrl.endsWith('/v1/posts')) {
      const requestBody = JSON.parse(options.body || '{}');
      if (requestBody.platforms) {
        return jsonResponse({
          candidates: [{
            id: 'uplika-connection-1',
            platform: 'instagram',
            handle: 'test_creator',
            status: accountStatus
          }]
        });
      }
      if (publishError) throw publishError;
      return jsonResponse(publishResponse);
    }

    if (requestUrl.endsWith('/v1/media/presign')) {
      return jsonResponse({
        id: 'media-42',
        uploadUrl: 'https://storage.example/upload',
        publicUrl: 'https://cdn.example/media-42.jpg'
      });
    }
    if (requestUrl === 'https://storage.example/upload') {
      return new Response('', { status: uploadStatus });
    }
    if (requestUrl.endsWith('/v1/media/media-42/complete')) {
      return jsonResponse({ success: true });
    }
    throw new Error(`Unexpected mocked Uplika request: ${requestUrl}`);
  });
  return calls;
}

describe('Uplika Instagram publishing', () => {
  beforeAll(() => {
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(mediaPath, Buffer.from('mock-image-content'));
  });

  afterAll(() => {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    queryOne.mockResolvedValue({
      id: mediaAssetId,
      workspace_id: workspaceId,
      storage_driver: 'local',
      storage_key: `uploads/${uploadDirName}/image.jpg`
    });
  });

  async function publish() {
    return await uplika.publishPostViaUplika('mock-api-key', {
      caption: 'Test caption',
      mediaUrl,
      connectionId: 'uplika-connection-1',
      workspaceId
    });
  }

  it('publishes the selected authorized account and preserves provider IDs', async () => {
    const calls = setupProvider();
    const result = await publish();

    expect(result).toMatchObject({
      success: true,
      postId: 'ig-post-42',
      status: 'published',
      mediaId: 'media-42',
      connectionId: 'uplika-connection-1'
    });
    expect(calls.map((call) => call.method)).toEqual(['POST', 'POST', 'PUT', 'POST', 'POST']);
    expect(calls[calls.length - 1].timeoutMs).toBe(120000);
  });

  it('rejects an expired connection without uploading media', async () => {
    const calls = setupProvider({ accountStatus: 'expired' });

    await expect(publish()).rejects.toMatchObject({
      stage: 'account authorization',
      retryable: false
    });
    expect(calls.some((call) => call.url.endsWith('/v1/media/presign'))).toBe(false);
  });

  it('reports a media upload failure as a retryable pre-publish failure', async () => {
    const calls = setupProvider({ uploadStatus: 503 });

    await expect(publish()).rejects.toMatchObject({
      stage: 'media upload',
      retryable: true,
      outcomeUnknown: false
    });
    expect(calls.some((call) => call.url.endsWith('/v1/posts') && call.method === 'POST')).toBe(true);
    expect(calls.some((call) => call.url === 'https://storage.example/upload')).toBe(true);
  });

  it('marks a timeout during the final provider publish as an unknown outcome', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    setupProvider({ publishError: timeout });

    await expect(publish()).rejects.toMatchObject({
      stage: 'provider publish',
      outcomeUnknown: true,
      retryable: false
    });
  });

  it('does not retry or report success while provider processing is still pending', async () => {
    const calls = setupProvider({ publishResponse: { id: 'operation-99', status: 'processing' } });

    await expect(publish()).rejects.toMatchObject({
      stage: 'provider processing',
      outcomeUnknown: true,
      retryable: false,
      providerOperationId: 'operation-99'
    });
    expect(calls.filter((call) => call.url.endsWith('/v1/posts'))).toHaveLength(2);
  });

  it('uses separate operation timeouts and retries only pre-publish transient stages', async () => {
    const calls = setupProvider({ uploadStatus: 500 });

    await expect(publish()).rejects.toMatchObject({ retryable: true });
    expect(calls.find((call) => call.url.endsWith('/v1/media/presign')).timeoutMs).toBe(30000);
    expect(calls.find((call) => call.url === 'https://storage.example/upload').timeoutMs).toBeGreaterThanOrEqual(30000);
  });
});
