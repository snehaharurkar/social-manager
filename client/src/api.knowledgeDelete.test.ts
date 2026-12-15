import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('Knowledge Hub delete and duplicate API client', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function lastCall() {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit | undefined];
    return { url: String(url), init: init || {} };
  }

  it('deletes one document with DELETE on its source id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      success: true,
      deleted: [{ id: 'abc', sourceName: 'a.txt' }],
      notFound: [],
      deletedChunkCount: 3,
      filesRemoved: 1
    }));
    const result = await api.deleteKnowledgeSource('abc');
    expect(lastCall().url).toMatch(/\/knowledge\/sources\/abc$/);
    expect(lastCall().init.method).toBe('DELETE');
    expect(result.deletedChunkCount).toBe(3);
  });

  it('bulk deletes with the ids in the JSON body', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      success: true, deleted: [], notFound: ['x'], deletedChunkCount: 0, filesRemoved: 0
    }));
    await api.deleteKnowledgeSources(['x', 'y']);
    expect(lastCall().url).toMatch(/\/knowledge\/sources\/bulk-delete$/);
    expect(lastCall().init.method).toBe('POST');
    expect(JSON.parse(String(lastCall().init.body))).toEqual({ sourceIds: ['x', 'y'] });
  });

  it('surfaces the server error message when a delete is refused', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { success: false, error: 'Knowledge source not found.' }));
    await expect(api.deleteKnowledgeSource('missing')).rejects.toThrow('Knowledge source not found.');
  });

  it('loads the duplicate report', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      success: true, groups: [], suggestedSourceIds: [], totalGroups: 0
    }));
    const report = await api.getKnowledgeDuplicates();
    expect(lastCall().url).toMatch(/\/knowledge\/duplicates$/);
    expect(report.totalGroups).toBe(0);
  });
});
