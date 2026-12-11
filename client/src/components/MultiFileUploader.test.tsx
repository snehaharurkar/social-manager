import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MultiFileUploader } from './MultiFileUploader';

describe('MultiFileUploader reusable component', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        writable: true,
        value: vi.fn(() => 'blob:preview-url')
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:preview-url');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        writable: true,
        value: vi.fn()
      });
    }
  });

  it('supports multiple image, video, document, and mixed selections cumulatively without losing prior files', () => {
    const onFilesChange = vi.fn();
    render(
      <MultiFileUploader
        ariaLabel="Select batch files"
        multiple
        maxFiles={10}
        onFilesChange={onFilesChange}
      />
    );

    const input = screen.getByLabelText('Select batch files') as HTMLInputElement;
    expect(input.multiple).toBe(true);

    const img1 = new File(['png1'], 'photo1.png', { type: 'image/png' });
    const img2 = new File(['jpg2'], 'photo2.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [img1, img2] } });

    expect(screen.getByText('photo1.png')).toBeTruthy();
    expect(screen.getByText('photo2.jpg')).toBeTruthy();

    // Add videos + PDF documents in subsequent selections without losing photos
    const vid1 = new File(['mp4data'], 'promo1.mp4', { type: 'video/mp4' });
    const doc1 = new File(['%PDF-1.4'], 'guide.pdf', { type: 'application/pdf' });
    const doc2 = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [vid1, doc1, doc2] } });

    expect(screen.getByText('photo1.png')).toBeTruthy();
    expect(screen.getByText('photo2.jpg')).toBeTruthy();
    expect(screen.getByText('promo1.mp4')).toBeTruthy();
    expect(screen.getByText('guide.pdf')).toBeTruthy();
    expect(screen.getByText('notes.txt')).toBeTruthy();

    const lastCallFiles = onFilesChange.mock.calls[onFilesChange.mock.calls.length - 1][0] as File[];
    expect(lastCallFiles.map((f) => f.name)).toEqual([
      'photo1.png',
      'photo2.jpg',
      'promo1.mp4',
      'guide.pdf',
      'notes.txt'
    ]);

    // Remove individual file and verify others remain
    fireEvent.click(screen.getByLabelText('Remove promo1.mp4'));
    expect(screen.queryByText('promo1.mp4')).toBeNull();
    expect(screen.getByText('photo1.png')).toBeTruthy();
    expect(screen.getByText('guide.pdf')).toBeTruthy();

    // Clear all files
    fireEvent.click(screen.getByRole('button', { name: /Clear all/i }));
    expect(screen.queryByText('photo1.png')).toBeNull();
    expect(screen.queryByText('guide.pdf')).toBeNull();
  });

  it('supports drag-and-drop multiple files', () => {
    const onFilesChange = vi.fn();
    render(
      <MultiFileUploader
        ariaLabel="Drop media"
        allowedExtensions={['.png', '.mp4']}
        onFilesChange={onFilesChange}
      />
    );

    const dropzone = screen.getByRole('region', { name: /Drop media dropzone/i });
    const f1 = new File(['img'], 'hero.png', { type: 'image/png' });
    const f2 = new File(['vid'], 'clip.mp4', { type: 'video/mp4' });
    fireEvent.drop(dropzone, { dataTransfer: { files: [f1, f2] } });

    expect(screen.getByText('hero.png')).toBeTruthy();
    expect(screen.getByText('clip.mp4')).toBeTruthy();
  });

  it('validates extension, MIME type, individual size, total size, and file count limits with clear errors', () => {
    const onValidationErrors = vi.fn();
    render(
      <MultiFileUploader
        ariaLabel="Validated picker"
        allowedExtensions={['.png', '.pdf']}
        allowedMimeTypes={['image/png', 'application/pdf']}
        maxFiles={2}
        maxFileSizeBytes={1024}
        maxTotalSizeBytes={1500}
        onValidationErrors={onValidationErrors}
      />
    );

    const input = screen.getByLabelText('Validated picker');
    const badExt = new File(['x'], 'script.exe', { type: 'application/octet-stream' });
    const badMime = new File(['x'], 'fake.pdf', { type: 'text/html' });
    const tooBig = new File([new Uint8Array(2048)], 'big.pdf', { type: 'application/pdf' });
    const ok1 = new File([new Uint8Array(900)], 'ok1.pdf', { type: 'application/pdf' });
    const ok2 = new File([new Uint8Array(900)], 'ok2.png', { type: 'image/png' });
    const ok3 = new File([new Uint8Array(100)], 'ok3.png', { type: 'image/png' });

    fireEvent.change(input, { target: { files: [badExt, badMime, tooBig, ok1, ok2, ok3] } });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Unsupported file type: script.exe');
    expect(alert.textContent).toContain('fake.pdf: Invalid MIME type (text/html)');
    expect(alert.textContent).toContain('big.pdf must be 1 KB or smaller');
    expect(alert.textContent).toContain('ok2.png: Adding this file exceeds total upload limit');
    // ok1 (900 B) and ok3 (100 B, total 1000 B <= 1500 B, 2/2 files) succeeded validation without silently losing them
    expect(screen.getByText('ok1.pdf')).toBeTruthy();
    expect(screen.getByText('ok3.png')).toBeTruthy();

    // Selecting one more exceeds maxFiles=2
    const ok4 = new File([new Uint8Array(50)], 'extra.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [ok4] } });
    expect(screen.getByRole('alert').textContent).toContain('Exceeds maximum of 2 files');
  });

  it('handles partial upload failure and retries ONLY failed files without re-uploading succeeded ones', async () => {
    let failSecond = true;
    const uploadHandler = vi.fn(async (file: File, onProgress: (pct: number) => void) => {
      onProgress(50);
      if (file.name === 'b-fail.png' && failSecond) {
        throw new Error('Network timeout on b-fail.png');
      }
      onProgress(100);
      return { url: `/uploads/${file.name}`, name: file.name };
    });
    const onUploaded = vi.fn();

    render(
      <MultiFileUploader
        ariaLabel="Batch retry picker"
        uploadHandler={uploadHandler}
        onUploaded={onUploaded}
      />
    );

    const input = screen.getByLabelText('Batch retry picker');
    const f1 = new File(['aaa'], 'a-pass.png', { type: 'image/png' });
    const f2 = new File(['bbb'], 'b-fail.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [f1, f2] } });

    await waitFor(() => {
      expect(screen.getByText('Network timeout on b-fail.png')).toBeTruthy();
    });

    expect(uploadHandler).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Uploaded')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Retry failed \(1\)/i })).toBeTruthy();

    // Flip failure flag and click Retry failed -> MUST only upload b-fail.png
    failSecond = false;
    fireEvent.click(screen.getByRole('button', { name: /Retry failed \(1\)/i }));

    await waitFor(() => {
      expect(screen.getAllByLabelText('Uploaded')).toHaveLength(2);
    });

    expect(uploadHandler).toHaveBeenCalledTimes(3);
    expect(uploadHandler.mock.calls[2][0].name).toBe('b-fail.png');
  });

  it('preserves single-file mode when multiple is false', () => {
    const onFilesChange = vi.fn();
    render(
      <MultiFileUploader
        ariaLabel="Single file picker"
        multiple={false}
        onFilesChange={onFilesChange}
      />
    );

    const input = screen.getByLabelText('Single file picker') as HTMLInputElement;
    expect(input.multiple).toBe(false);

    const first = new File(['1'], 'first.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [first] } });
    expect(screen.getByText('first.png')).toBeTruthy();

    const second = new File(['2'], 'second.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [second] } });
    expect(screen.queryByText('first.png')).toBeNull();
    expect(screen.getByText('second.png')).toBeTruthy();
  });
});
