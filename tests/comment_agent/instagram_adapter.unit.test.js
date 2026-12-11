const {
  syncInstagramChannelComments
} = require('../../server/services/commentAgent/platforms/instagramAdapter');

describe('Instagram comment sync provider dispatch', () => {
  it('does not send Uplika credentials or connection IDs to the Meta Graph adapter', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const channel = {
      id: 'ig_uplika_conn_test',
      workspace_id: '00000000-0000-4000-8000-000000000001',
      platform: 'instagram',
      platform_id: 'conn_test',
      access_token: 'uplika-secret-not-for-meta',
      metadata: JSON.stringify({
        provider: 'uplika',
        connectionId: 'conn_test'
      })
    };

    try {
      await expect(syncInstagramChannelComments({
        workspaceId: channel.workspace_id,
        channel
      })).rejects.toMatchObject({
        name: 'UnsupportedCommentSyncProviderError',
        code: 'UNSUPPORTED_COMMENT_SYNC_PROVIDER',
        stage: 'provider_selection',
        statusCode: 501
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
