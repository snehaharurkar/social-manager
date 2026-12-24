import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import type { CourseCatalog } from '../courseCatalogTypes';
import { CourseCatalogPanel } from './CourseCatalogPanel';

vi.mock('../api', () => ({
  api: {
    getCourseCatalog: vi.fn(),
    getKnowledgeSources: vi.fn(),
    uploadKnowledgeDocuments: vi.fn(),
    addDefaultCourseCategories: vi.fn(),
    createKnowledgeLink: vi.fn(),
    setDocumentCategory: vi.fn()
  }
}));

const mocked = vi.mocked(api);

const catalog: CourseCatalog = {
  categories: [
    { id: 'c-aws', name: 'AWS', slug: 'aws', emoji: '☁️', description: null, sort_order: 10, is_active: true, course_count: 0, document_count: 1 },
    { id: 'c-gcp', name: 'GCP', slug: 'gcp', emoji: '🌐', description: null, sort_order: 20, is_active: true, course_count: 0, document_count: 0 }
  ],
  courses: [],
  links: [],
  sourceCategories: [{ source_id: 's1', category_id: 'c-aws' }]
};

describe('CourseCatalogPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getCourseCatalog.mockResolvedValue(catalog);
    mocked.getKnowledgeSources.mockResolvedValue({
      sources: [{ id: 's1', source_name: 'AWSAnsible.pdf', display_status: 'ready', is_active: true }],
      summary: { total: 1, processed: 1, processing: 0, failed: 0 },
      pagination: { limit: 100, offset: 0, total: 1 }
    } as never);
  });

  it('offers the 12 main courses when no category exists', async () => {
    mocked.getCourseCatalog.mockResolvedValueOnce({ ...catalog, categories: [], sourceCategories: [] });
    mocked.addDefaultCourseCategories.mockResolvedValue({ created: 12 });
    render(<CourseCatalogPanel />);
    fireEvent.click(await screen.findByRole('button', { name: /add the 12 main courses/i }));
    await waitFor(() => expect(mocked.addDefaultCourseCategories).toHaveBeenCalled());
    expect(await screen.findByText('Added 12 main course categories.')).toBeTruthy();
  });

  it('uploads PDFs straight into a category', async () => {
    mocked.uploadKnowledgeDocuments.mockResolvedValue({ id: 'b1', sources: [] } as never);
    const changed = vi.fn();
    const { container } = render(<CourseCatalogPanel onDocumentsChanged={changed} />);
    expect(await screen.findByText('☁️ AWS')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Upload PDFs to GCP' }));
    const input = container.querySelector('[data-testid="category-upload-input"]') as HTMLInputElement;
    const file = new File(['%PDF-1.4'], 'GCP Architect.pdf', { type: 'application/pdf' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(mocked.uploadKnowledgeDocuments).toHaveBeenCalledWith([file], { categoryId: 'c-gcp' }));
    expect(changed).toHaveBeenCalled();
  });

  it('saves a link with when-to-share and platforms', async () => {
    mocked.createKnowledgeLink.mockResolvedValue({ link: {} as never });
    render(<CourseCatalogPanel />);
    fireEvent.click(await screen.findByRole('button', { name: /add link/i }));
    fireEvent.change(screen.getByLabelText('Link title'), { target: { value: 'Demo' } });
    fireEvent.change(screen.getByLabelText('Link URL'), { target: { value: 'https://example.com/demo' } });
    fireEvent.change(screen.getByLabelText('When to share'), { target: { value: 'asks for a demo' } });
    fireEvent.change(screen.getByLabelText('Keywords'), { target: { value: 'demo, trial' } });
    fireEvent.click(screen.getByLabelText('YouTube comments'));
    fireEvent.click(screen.getByRole('button', { name: 'Save link' }));
    await waitFor(() => expect(mocked.createKnowledgeLink).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Demo',
      url: 'https://example.com/demo',
      shareWhen: 'asks for a demo',
      keywords: ['demo', 'trial'],
      platforms: ['youtube']
    })));
  });
});
