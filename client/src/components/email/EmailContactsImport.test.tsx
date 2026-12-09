import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { EmailContactsTab } from './EmailContactsTab';
import { autoDetectContactColumns, buildContactImportPreview } from './contactImportUtils';

vi.mock('../../api', () => ({
  api: {
    getEmailContacts: vi.fn(),
    getEmailSuppressions: vi.fn(),
    inspectEmailContactsSheet: vi.fn(),
    importEmailContactsSheet: vi.fn(),
    saveEmailCampaign: vi.fn(),
    sendTestEmailCampaign: vi.fn(),
    dispatchEmailCampaign: vi.fn(),
    getCampaignRecipientsPage: vi.fn()
  },
  getApiBase: () => ''
}));

describe('Email Contacts Excel & CSV Import Flow', () => {
  const notify = vi.fn();
  const refresh = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getEmailContacts).mockResolvedValue([]);
    vi.mocked(api.getEmailSuppressions).mockResolvedValue([]);
  });

  it('intelligently maps varied column names regardless of column order', () => {
    const headers = ['Organization', 'Contact Number', 'E-mail', 'Contact Name', 'Designation', 'URL'];
    const map = autoDetectContactColumns(headers);

    expect(map.company).toBe('Organization');
    expect(map.phone).toBe('Contact Number');
    expect(map.email).toBe('E-mail');
    expect(map.name).toBe('Contact Name');
    expect(map.job_title).toBe('Designation');
    expect(map.website).toBe('URL');

    const preview = buildContactImportPreview(
      headers,
      [
        ['Acme Inc', '555-0100', 'ada@acme.com', 'Ada Lovelace', 'CTO', 'https://acme.com'],
        ['', '', '', '', '', ''], // empty row skipped
        ['Acme Inc', '555-0100', 'ADA@acme.com', 'Ada Duplicate', 'CTO', 'https://acme.com'],
        ['Beta LLC', '555-0200', '', 'No Email', 'VP', 'https://beta.io'],
        ['Gamma', '555-0300', 'not-an-email', 'Bad Email', 'Lead', '']
      ],
      map,
      []
    );

    expect(preview.totalRows).toBe(4);
    expect(preview.validCount).toBe(1);
    expect(preview.duplicateCount).toBe(1);
    expect(preview.invalidCount).toBe(2);
    expect(preview.rows[0]).toMatchObject({
      name: 'Ada Lovelace',
      email: 'ada@acme.com',
      phone: '555-0100',
      company: 'Acme Inc',
      job_title: 'CTO',
      website: 'https://acme.com',
      status: 'valid'
    });
  });

  it('populates the contact preview immediately on file selection before clicking Import', async () => {
    vi.mocked(api.inspectEmailContactsSheet).mockResolvedValue({
      success: true,
      filePath: 'contacts_123_leads.xlsx',
      sheetName: 'LeadsSheet',
      sheetNames: ['LeadsSheet', 'Archive'],
      headers: ['Organization', 'Mobile', 'Email Address', 'Full Name', 'Designation', 'Website'],
      rows: [
        ['Northstar Labs', '555-2211', 'sarah@northstar.io', 'Sarah Jenkins', 'Head of Growth', 'https://northstar.io'],
        ['Northstar Labs', '555-2211', 'sarah@northstar.io', 'Sarah Duplicate', 'Head of Growth', 'https://northstar.io'],
        ['Missing Inc', '555-0000', '', 'No Email', 'Analyst', '']
      ],
      totalRows: 3,
      emptyRowsSkipped: 1
    });
    vi.mocked(api.importEmailContactsSheet).mockResolvedValue({
      success: true,
      totalRows: 3,
      created: 1,
      updated: 1,
      skippedInvalid: 1
    });

    render(
      <EmailContactsTab
        accounts={[]}
        contacts={[]}
        lists={[{ id: 7, name: 'VIP Leads', member_count: 0 }]}
        segments={[]}
        onRefresh={refresh}
        onNotify={notify}
        onQuickEmail={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Import Contacts/i }));
    const modal = screen.getByRole('dialog', { name: 'Import contacts modal' });
    const input = within(modal).getByLabelText('Upload spreadsheet file') as HTMLInputElement;
    expect(input.accept).toContain('.xlsx');
    expect(input.accept).toContain('.xls');
    expect(input.accept).toContain('.csv');

    const file = new File(['dummy-xlsx-bytes'], 'leads.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(api.inspectEmailContactsSheet).toHaveBeenCalledWith(file));

    // Preview must populate BEFORE clicking Import!
    expect((await within(modal).findAllByText('sarah@northstar.io')).length).toBe(2);
    expect(within(modal).getByText('Sarah Jenkins')).toBeTruthy();
    expect(within(modal).getAllByText('555-2211').length).toBe(2);
    expect(within(modal).getAllByText('Northstar Labs').length).toBeGreaterThan(0);
    expect(within(modal).getAllByText('Head of Growth').length).toBeGreaterThan(0);
    expect(within(modal).getAllByText('https://northstar.io').length).toBeGreaterThan(0);
    expect(within(modal).getByText(/First worksheet of 2/i)).toBeTruthy();
    expect(within(modal).getByText('Total rows detected')).toBeTruthy();
    expect(within(modal).getByText('Valid contacts')).toBeTruthy();
    expect(within(modal).getByText('Invalid rows')).toBeTruthy();
    expect(within(modal).getByText('Duplicate contacts')).toBeTruthy();
    expect(api.importEmailContactsSheet).not.toHaveBeenCalled();

    // Test manual column remapping updates preview live (e.g. skip Company -> shows '—')
    fireEvent.change(within(modal).getByLabelText('Map Company'), { target: { value: '' } });
    expect(within(modal).queryByText('Northstar Labs')).toBeNull();
    fireEvent.change(within(modal).getByLabelText('Map Company'), { target: { value: 'Organization' } });
    expect(within(modal).getAllByText('Northstar Labs').length).toBeGreaterThan(0);

    // Confirm import
    fireEvent.click(within(modal).getByRole('button', { name: 'Import 1 Contact(s)' }));
    await waitFor(() => expect(api.importEmailContactsSheet).toHaveBeenCalledWith(expect.objectContaining({
      filePath: 'contacts_123_leads.xlsx',
      mapping: expect.objectContaining({
        email: 'Email Address',
        name: 'Full Name',
        phone: 'Mobile',
        company: 'Organization',
        job_title: 'Designation',
        website: 'Website'
      })
    })));
    expect(refresh).toHaveBeenCalled();
  });

  it('shows a clear error message for unsupported file formats instead of an empty preview', async () => {
    render(
      <EmailContactsTab
        accounts={[]}
        contacts={[]}
        lists={[]}
        segments={[]}
        onRefresh={refresh}
        onNotify={notify}
        onQuickEmail={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Import Contacts/i }));
    const modal = screen.getByRole('dialog', { name: 'Import contacts modal' });
    const input = within(modal).getByLabelText('Upload spreadsheet file');

    const badFile = new File(['%PDF-1.4'], 'document.pdf', { type: 'application/pdf' });
    fireEvent.change(input, { target: { files: [badFile] } });

    expect(await within(modal).findByRole('alert')).toBeTruthy();
    expect(within(modal).getByText(/Unsupported file format/i)).toBeTruthy();
    expect(api.inspectEmailContactsSheet).not.toHaveBeenCalled();
  });
});
