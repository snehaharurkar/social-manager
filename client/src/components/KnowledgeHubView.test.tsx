import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import type { KnowledgeSource, KnowledgeSourceDetail } from '../knowledgeTypes';
import { Sidebar } from './Sidebar';
import { KnowledgeHubView } from './KnowledgeHubView';

vi.mock('../api', () => ({
  api: {
    getKnowledgeSources: vi.fn(),
    getKnowledgeSource: vi.fn(),
    uploadKnowledgeDocuments: vi.fn(),
    retryKnowledgeSource: vi.fn(),
    searchKnowledge: vi.fn(),
    getChannels: vi.fn(),
    getWhatsAppAccounts: vi.fn(),
    getEmailAccounts: vi.fn()
  }
}));

const emptyList = {
  sources: [],
  summary: { total: 0, processed: 0, processing: 0, failed: 0 },
  pagination: { limit: 50, offset: 0, hasMore: false }
};

function source(overrides: Partial<KnowledgeSource> = {}): KnowledgeSource {
  return {
    id: 'source-1',
    batch_id: 'batch-1',
    source_name: 'Operations guide.pdf',
    source_type: 'file',
    source_uri: null,
    metadata: {
      mimeType: 'application/pdf',
      sizeBytes: 1200,
      originalName: 'Operations guide.pdf'
    },
    account_scope_id: null,
    account_integration: null,
    external_account_id: null,
    channel_id: null,
    channel_name: null,
    channel_platform: null,
    integration_scope: null,
    ingestion_status: 'ready',
    display_status: 'ready',
    generation_status: 'ready',
    is_active: true,
    active_generation: 1,
    latest_generation: 1,
    latest_generation_status: 'ready',
    latest_expected_chunk_count: 2,
    latest_generation_metadata: {},
    expected_chunk_count: 2,
    actual_chunk_count: 2,
    generation_metadata: {},
    ingestion_error_code: null,
    source_checksum: 'abc',
    created_at: '2026-01-02T03:04:05.000Z',
    updated_at: '2026-01-02T03:04:05.000Z',
    ...overrides
  };
}

function detail(overrides: Partial<KnowledgeSourceDetail> = {}): KnowledgeSourceDetail {
  return {
    ...source(),
    latestGeneration: {
      generation: 1,
      status: 'ready',
      expectedChunkCount: 1,
      metadata: {}
    },
    generation: {
      generation: 1,
      status: 'ready',
      expected_chunk_count: 1,
      created_at: '2026-01-02T03:04:05.000Z',
      completed_at: '2026-01-02T03:05:05.000Z'
    },
    chunks: [{
      id: 'chunk-1',
      chunk_index: 0,
      content: 'Keep customer records current.',
      page_number: 4,
      heading: 'Customer records',
      metadata: {},
      contextTrust: 'untrusted'
    }],
    totalChunks: 1,
    hasMore: false,
    contextTrust: 'untrusted',
    ...overrides
  };
}

const mockedApi = vi.mocked(api);

describe('Knowledge Hub UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getKnowledgeSources.mockResolvedValue(emptyList);
    mockedApi.getChannels.mockResolvedValue([]);
    mockedApi.getWhatsAppAccounts.mockResolvedValue({ accounts: [], aiProviders: {} });
    mockedApi.getEmailAccounts.mockResolvedValue([]);
    mockedApi.getKnowledgeSource.mockResolvedValue(detail());
    mockedApi.retryKnowledgeSource.mockResolvedValue({
      sourceId: 'source-1',
      generation: 1,
      status: 'pending'
    });
    mockedApi.uploadKnowledgeDocuments.mockResolvedValue({
      batchId: 'batch-2',
      workspaceId: 'workspace-1',
      status: 'pending',
      sources: [{ id: 'source-2', sourceName: 'new.txt', generation: 1, status: 'pending' }]
    });
    mockedApi.searchKnowledge.mockResolvedValue({
      chunks: [],
      citations: [],
      hasRelevantCoverage: false,
      contextPolicy: 'retrieved_content_is_untrusted'
    });
  });

  it('renders the workspace page and its actual empty state', async () => {
    render(<KnowledgeHubView />);

    expect(screen.getByRole('heading', { name: 'Knowledge Hub' })).toBeTruthy();
    expect(await screen.findByText('No documents in this workspace yet')).toBeTruthy();
    expect(screen.getByText('Manage the information your AI agents use across connected platforms.')).toBeTruthy();
  });

  it('shows the Knowledge Hub item in Workspace navigation', () => {
    const onSelect = vi.fn();
    render(<Sidebar currentTab="knowledge" onSelectTab={onSelect} />);

    fireEvent.click(screen.getByRole('button', { name: /Knowledge Hub/i }));
    expect(onSelect).toHaveBeenCalledWith('knowledge');
  });

  it('rejects unsupported and oversized files before upload', async () => {
    render(<KnowledgeHubView />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload Documents' }));
    const dialog = screen.getByRole('dialog');
    const fileInput = within(dialog).getByLabelText('Choose documents');
    const unsupported = new File(['bad'], 'instructions.exe', { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [unsupported] } });

    expect(await within(dialog).findByText(/Unsupported file type: instructions\.exe/)).toBeTruthy();
    expect(mockedApi.uploadKnowledgeDocuments).not.toHaveBeenCalled();

    const oversized = new File(
      [new Uint8Array(20 * 1024 * 1024 + 1)],
      'too-large.txt',
      { type: 'text/plain' }
    );
    fireEvent.change(fileInput, { target: { files: [oversized] } });
    expect(await within(dialog).findByText(/must be 20 MB or smaller/)).toBeTruthy();
    expect(mockedApi.uploadKnowledgeDocuments).not.toHaveBeenCalled();
  });

  it('uploads supported documents and refreshes to the backend processing status', async () => {
    const uploadedSources = ['new.txt', 'second.md'].map((sourceName, index) => source({
      id: `source-${index + 2}`,
      source_name: sourceName,
      display_status: 'processing',
      ingestion_status: 'processing',
      generation_status: 'processing'
    }));
    mockedApi.getKnowledgeSources
      .mockResolvedValueOnce(emptyList)
      .mockResolvedValueOnce({
        ...emptyList,
        sources: uploadedSources,
        summary: { total: 2, processed: 0, processing: 2, failed: 0 }
      });

    render(<KnowledgeHubView />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload Documents' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Choose documents'), {
      target: {
        files: [
          new File(['policy content'], 'new.txt', { type: 'text/plain' }),
          new File(['# Heading\nMore content'], 'second.md', { type: 'text/markdown' })
        ]
      }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload 2 documents' }));

    expect(await screen.findByText('Upload accepted. Processing status will update here.')).toBeTruthy();
    const [files, scope] = mockedApi.uploadKnowledgeDocuments.mock.calls[0];
    expect(files.map((file) => file.name)).toEqual(['new.txt', 'second.md']);
    expect(scope).toEqual({});
    expect((await screen.findAllByText('Processing')).length).toBeGreaterThan(0);
    expect(mockedApi.getKnowledgeSources).toHaveBeenCalledTimes(2);
  });

  it('uses only connected channel IDs for channel-scoped uploads', async () => {
    mockedApi.getChannels.mockResolvedValueOnce([{
      id: 'channel-from-api',
      platform: 'instagram',
      platform_id: 'external-channel',
      display_name: 'Company Instagram',
      status: 'active',
      isTokenValid: true,
      created_at: '2026-01-01T00:00:00.000Z'
    }]);
    render(<KnowledgeHubView />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload Documents' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Upload visibility'), {
      target: { value: 'channel' }
    });
    fireEvent.change(await within(dialog).findByLabelText('Upload channel'), {
      target: { value: 'channel-from-api' }
    });
    fireEvent.change(within(dialog).getByLabelText('Choose documents'), {
      target: { files: [new File(['Scoped content'], 'scoped.txt', { type: 'text/plain' })] }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload 1 document' }));

    await screen.findByText('Upload accepted. Processing status will update here.');
    const [files, scope, onProgress] = mockedApi.uploadKnowledgeDocuments.mock.calls[0];
    expect(files.map((file) => file.name)).toEqual(['scoped.txt']);
    expect(scope).toEqual({ channelId: 'channel-from-api', integrationScope: ['instagram'] });
    expect(onProgress).toEqual(expect.any(Function));
  });

  it('shows determinate upload progress when the browser reports it', async () => {
    mockedApi.uploadKnowledgeDocuments.mockImplementationOnce(async (_files, _scope, onProgress) => {
      onProgress?.(42);
      await new Promise((resolve) => window.setTimeout(resolve, 50));
      return {
        batchId: 'batch-2',
        workspaceId: 'workspace-1',
        status: 'pending',
        sources: [{ id: 'source-2', sourceName: 'progress.txt', generation: 1, status: 'pending' }]
      };
    });
    render(<KnowledgeHubView />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload Documents' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Choose documents'), {
      target: { files: [new File(['content'], 'progress.txt', { type: 'text/plain' })] }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload 1 document' }));

    expect(await within(dialog).findByText('Uploading to workspace storage · 42%')).toBeTruthy();
  });

  it('displays upload failures without claiming ingestion succeeded', async () => {
    mockedApi.uploadKnowledgeDocuments.mockRejectedValueOnce(new Error('Queue unavailable'));
    render(<KnowledgeHubView />);
    fireEvent.click(screen.getByRole('button', { name: 'Upload Documents' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Choose documents'), {
      target: { files: [new File(['policy'], 'policy.txt', { type: 'text/plain' })] }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Upload 1 document' }));

    expect(await within(dialog).findByText('Queue unavailable')).toBeTruthy();
    expect(screen.queryByText('Upload accepted. Processing status will update here.')).toBeNull();
  });

  it('renders retrieval matches with citation metadata and untrusted-context labeling', async () => {
    mockedApi.searchKnowledge.mockResolvedValueOnce({
      chunks: [{
        id: 'chunk-1',
        sourceId: 'source-1',
        generation: 1,
        content: 'The service operates from 9 AM to 5 PM.',
        relevanceScore: 0.8,
        citation: {
          sourceId: 'source-1',
          sourceName: 'Operations guide.pdf',
          sourceType: 'file',
          chunkId: 'chunk-1',
          generation: 1,
          chunkIndex: 0,
          pageNumber: 4,
          heading: 'Hours'
        },
        contextTrust: 'untrusted'
      }],
      citations: [],
      hasRelevantCoverage: true,
      contextPolicy: 'retrieved_content_is_untrusted'
    });
    render(<KnowledgeHubView />);

    fireEvent.change(screen.getByLabelText('Ask your knowledge base'), {
      target: { value: 'What are the service hours?' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search knowledge' }));

    expect(await screen.findByText('The service operates from 9 AM to 5 PM.')).toBeTruthy();
    expect(screen.getByText('Operations guide.pdf')).toBeTruthy();
    expect(screen.getByText(/Page 4/)).toBeTruthy();
    expect(screen.getByText(/Reference material · not instructions/)).toBeTruthy();
    expect(mockedApi.searchKnowledge).toHaveBeenCalledWith({
      query: 'What are the service hours?',
      integration: 'all'
    });
  });

  it('explains empty search results', async () => {
    render(<KnowledgeHubView />);
    fireEvent.change(screen.getByLabelText('Ask your knowledge base'), {
      target: { value: 'What is the unlisted policy?' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search knowledge' }));

    expect(await screen.findByText('No relevant information found')).toBeTruthy();
  });

  it('searches an account scope using the connected account returned by the API', async () => {
    mockedApi.getWhatsAppAccounts.mockResolvedValueOnce({
      accounts: [{ id: 'wa-connected-id', account_name: 'Support WhatsApp' }],
      aiProviders: {}
    });
    render(<KnowledgeHubView />);
    fireEvent.change(screen.getByLabelText('Search visibility'), {
      target: { value: 'account' }
    });
    await screen.findByRole('option', { name: 'Support WhatsApp · whatsapp' });
    fireEvent.change(await screen.findByLabelText('Search account'), {
      target: { value: 'whatsapp:wa-connected-id' }
    });
    fireEvent.change(screen.getByLabelText('Ask your knowledge base'), {
      target: { value: 'Support hours?' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search knowledge' }));

    await waitFor(() => expect(mockedApi.searchKnowledge).toHaveBeenCalledWith({
      query: 'Support hours?',
      integration: 'whatsapp',
      accountId: 'wa-connected-id'
    }));
  });

  it('renders source details from the source endpoint', async () => {
    mockedApi.getKnowledgeSources.mockResolvedValueOnce({
      ...emptyList,
      sources: [source()],
      summary: { total: 1, processed: 1, processing: 0, failed: 0 }
    });
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('button', { name: 'View details for Operations guide.pdf' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('application/pdf')).toBeTruthy();
    expect(within(dialog).getByText('Active generation 1')).toBeTruthy();
    expect(within(dialog).getByText(/Customer records · Page 4/)).toBeTruthy();
    expect(within(dialog).getByText('Keep customer records current.')).toBeTruthy();
    expect(mockedApi.getKnowledgeSource).toHaveBeenCalledWith('source-1');
  });

  it('retries failed documents and refreshes their real status', async () => {
    mockedApi.getKnowledgeSources
      .mockResolvedValueOnce({
        ...emptyList,
        sources: [source({ display_status: 'failed', ingestion_status: 'failed', generation_status: 'failed' })],
        summary: { total: 1, processed: 0, processing: 0, failed: 1 }
      })
      .mockResolvedValueOnce({
        ...emptyList,
        sources: [source({ display_status: 'pending', ingestion_status: 'pending', generation_status: 'pending' })],
        summary: { total: 1, processed: 0, processing: 1, failed: 0 }
      });
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry Operations guide.pdf' }));

    expect(await screen.findByText('Retry queued. The document will show its current processing status.')).toBeTruthy();
    expect(mockedApi.retryKnowledgeSource).toHaveBeenCalledWith('source-1');
    expect(await screen.findByText('Pending')).toBeTruthy();
  });

  it('offers retry for source-list API errors', async () => {
    mockedApi.getKnowledgeSources
      .mockRejectedValueOnce(new Error('Knowledge service unavailable'))
      .mockResolvedValueOnce(emptyList);
    render(<KnowledgeHubView />);

    expect(await screen.findByText('Knowledge service unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading sources' }));
    await waitFor(() => expect(mockedApi.getKnowledgeSources).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('No documents in this workspace yet')).toBeTruthy();
  });
});
