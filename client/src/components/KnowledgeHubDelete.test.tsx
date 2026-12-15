import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import type { KnowledgeSource } from '../knowledgeTypes';
import { KnowledgeHubView } from './KnowledgeHubView';

vi.mock('../api', () => ({
  api: {
    getKnowledgeSources: vi.fn(),
    getKnowledgeSource: vi.fn(),
    uploadKnowledgeDocuments: vi.fn(),
    retryKnowledgeSource: vi.fn(),
    deleteKnowledgeSource: vi.fn(),
    deleteKnowledgeSources: vi.fn(),
    getKnowledgeDuplicates: vi.fn(),
    searchKnowledge: vi.fn(),
    getChannels: vi.fn(),
    getWhatsAppAccounts: vi.fn(),
    getEmailAccounts: vi.fn()
  }
}));

function source(id: string, name: string, overrides: Partial<KnowledgeSource> = {}): KnowledgeSource {
  return {
    id,
    batch_id: 'batch-1',
    source_name: name,
    source_type: 'file',
    source_uri: null,
    metadata: { mimeType: 'text/plain', sizeBytes: 100, originalName: name },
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
    latest_expected_chunk_count: 1,
    latest_generation_metadata: {},
    expected_chunk_count: 1,
    actual_chunk_count: 1,
    generation_metadata: {},
    ingestion_error_code: null,
    source_checksum: null,
    created_at: '2026-01-02T03:04:05.000Z',
    updated_at: '2026-01-02T03:04:05.000Z',
    ...overrides
  };
}

function list(sources: KnowledgeSource[]) {
  return {
    sources,
    summary: { total: sources.length, processed: sources.length, processing: 0, failed: 0 },
    pagination: { limit: 50, offset: 0, hasMore: false }
  };
}

const mockedApi = vi.mocked(api);
const docs = [
  source('id-a', 'Pricing.pdf'),
  source('id-b', 'FAQ.txt'),
  source('id-c', 'Pricing copy.pdf')
];

describe('Knowledge Hub delete, selection and duplicates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.getKnowledgeSources.mockResolvedValue(list(docs));
    mockedApi.getChannels.mockResolvedValue([]);
    mockedApi.getWhatsAppAccounts.mockResolvedValue({ accounts: [], aiProviders: {} });
    mockedApi.getEmailAccounts.mockResolvedValue([]);
  });

  it('selects and deselects single documents and all documents on the page', async () => {
    render(<KnowledgeHubView />);
    const pricing = await screen.findByRole('checkbox', { name: 'Select Pricing.pdf' }) as HTMLInputElement;
    const selectAll = screen.getByRole('checkbox', { name: 'Select all documents on this page' }) as HTMLInputElement;

    fireEvent.click(pricing);
    expect(pricing.checked).toBe(true);
    expect(selectAll.indeterminate).toBe(true);
    expect(screen.getByText('1 document selected')).toBeTruthy();

    fireEvent.click(pricing);
    expect(pricing.checked).toBe(false);
    expect(screen.queryByRole('toolbar', { name: 'Selected documents' })).toBeNull();

    fireEvent.click(selectAll);
    expect(screen.getByText('3 documents selected')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select FAQ.txt' }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(selectAll);
    expect(screen.queryByText(/documents selected/)).toBeNull();

    fireEvent.click(selectAll);
    fireEvent.click(screen.getByRole('button', { name: 'Deselect all' }));
    expect(screen.queryByText(/documents selected/)).toBeNull();
  });

  it('asks for confirmation before deleting one document and does nothing on cancel', async () => {
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete FAQ.txt' }));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Delete this document?')).toBeTruthy();
    expect(within(dialog).getByText(/FAQ\.txt/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockedApi.deleteKnowledgeSource).not.toHaveBeenCalled();
  });

  it('deletes one document after confirmation and refreshes the list', async () => {
    mockedApi.deleteKnowledgeSource.mockResolvedValue({
      deleted: [{ id: 'id-b', sourceName: 'FAQ.txt' }],
      notFound: [],
      deletedChunkCount: 4,
      filesRemoved: 1
    });
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete FAQ.txt' }));
    mockedApi.getKnowledgeSources.mockResolvedValue(list([docs[0], docs[2]]));
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(mockedApi.deleteKnowledgeSource).toHaveBeenCalledWith('id-b'));
    expect(await screen.findByText(/Deleted 1 document and 4 knowledge chunks/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('FAQ.txt')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('bulk deletes the selected documents in one request', async () => {
    mockedApi.deleteKnowledgeSources.mockResolvedValue({
      deleted: [{ id: 'id-a', sourceName: 'Pricing.pdf' }, { id: 'id-c', sourceName: 'Pricing copy.pdf' }],
      notFound: [],
      deletedChunkCount: 2,
      filesRemoved: 2
    });
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Pricing.pdf' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Pricing copy.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }));

    expect(within(screen.getByRole('alertdialog')).getByText('Delete 2 documents?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(mockedApi.deleteKnowledgeSources).toHaveBeenCalledWith(['id-a', 'id-c']));
    expect(await screen.findByText(/Deleted 2 documents/)).toBeTruthy();
    expect(screen.queryByText(/documents selected/)).toBeNull();
  });

  it('keeps the dialog open and shows the error when deletion fails', async () => {
    mockedApi.deleteKnowledgeSource.mockRejectedValue(new Error('Knowledge source not found.'));
    render(<KnowledgeHubView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Pricing.pdf' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));

    const dialog = screen.getByRole('alertdialog');
    expect(await within(dialog).findByText('Knowledge source not found.')).toBeTruthy();
  });

  it('finds duplicates, marks the oldest copy to keep and selects the rest', async () => {
    mockedApi.getKnowledgeDuplicates.mockResolvedValue({
      groups: [{
        reason: 'same_content',
        key: 'a'.repeat(64),
        keepSourceId: 'id-a',
        duplicateSourceIds: ['id-c'],
        sources: [
          { id: 'id-a', sourceName: 'Pricing.pdf', checksum: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z', ingestionStatus: 'ready', isActive: true, sizeBytes: 100, chunkCount: 1 },
          { id: 'id-c', sourceName: 'Pricing copy.pdf', checksum: 'a'.repeat(64), createdAt: '2026-01-03T00:00:00.000Z', ingestionStatus: 'ready', isActive: true, sizeBytes: 100, chunkCount: 1 }
        ]
      }],
      suggestedSourceIds: ['id-c'],
      totalGroups: 1
    });
    render(<KnowledgeHubView />);
    await screen.findByText('FAQ.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Find duplicates' }));

    const region = await screen.findByRole('region', { name: 'Duplicate documents' });
    expect(await within(region).findByText('Keep (oldest)')).toBeTruthy();
    expect(within(region).getByText(/Same content · 2 copies/)).toBeTruthy();

    fireEvent.click(within(region).getByRole('button', { name: 'Select all duplicates (1)' }));
    expect(screen.getByText('1 document selected')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select Pricing copy.pdf' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Select Pricing.pdf' }) as HTMLInputElement).checked).toBe(false);
  });

  it('says so when there are no duplicates', async () => {
    mockedApi.getKnowledgeDuplicates.mockResolvedValue({ groups: [], suggestedSourceIds: [], totalGroups: 0 });
    render(<KnowledgeHubView />);
    await screen.findByText('FAQ.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Find duplicates' }));
    expect(await screen.findByText('No duplicate documents found.')).toBeTruthy();
  });
});
