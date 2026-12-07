import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkBackendHealth, safeJson } from './api';

describe('backend health detection', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('checks the configured API health endpoint and recognizes a healthy backend', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' }
    }));

    await expect(checkBackendHealth()).resolves.toBe('connected');
    expect(fetchMock).toHaveBeenCalledWith('/api/health', { cache: 'no-store' });
  });

  it('reports an unhealthy response as degraded and a network failure as disconnected', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'degraded' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' }
      }))
      .mockRejectedValueOnce(new Error('Network unavailable'));

    await expect(checkBackendHealth()).resolves.toBe('degraded');
    await expect(checkBackendHealth()).resolves.toBe('disconnected');
  });

  it('does not label an HTML API response disconnected when the health endpoint is healthy', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));

    await expect(safeJson(
      new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html' } }),
      'Failed to fetch posts'
    )).rejects.toThrow('Failed to fetch posts');
  });

  it('uses the disconnected warning for an HTML API response only when health also fails', async () => {
    fetchMock.mockRejectedValue(new Error('Network unavailable'));

    await expect(safeJson(
      new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html' } })
    )).rejects.toThrow('Backend server is not connected');
  });
});
