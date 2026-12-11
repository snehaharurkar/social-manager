import type { EmailContact } from '../../types';

export interface ContactColumnMapping {
  email: string;
  name: string;
  phone: string;
  company: string;
  job_title: string;
  website: string;
  tags: string;
}

export interface InspectedSpreadsheetData {
  filePath: string;
  sheetName?: string;
  sheetNames?: string[];
  headers: string[];
  rows?: string[][];
  previewRows?: string[][];
  suggestedMapping?: Partial<ContactColumnMapping>;
  totalRows: number;
  emptyRowsSkipped?: number;
}

export interface PreviewContactRow {
  rowNumber: number;
  name: string;
  email: string;
  phone: string;
  company: string;
  job_title: string;
  website: string;
  tags: string;
  status: 'valid' | 'invalid' | 'duplicate';
  statusReason: string;
  alreadyExists: boolean;
}

export interface ContactImportPreviewSummary {
  totalRows: number;
  validCount: number;
  invalidCount: number;
  duplicateCount: number;
  existingCount: number;
  rows: PreviewContactRow[];
}

export function isValidContactEmail(raw = ''): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(raw || '').trim().toLowerCase());
}

export function autoDetectContactColumns(headers: string[] = []): ContactColumnMapping {
  const normalized = headers.map((h) => ({
    raw: String(h || ''),
    compact: String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  }));

  const findHeader = (exactCandidates: string[], partialCandidates: string[], excludeCompact: string[] = []) => {
    for (const cand of exactCandidates) {
      const hit = normalized.find((h) => h.compact === cand);
      if (hit) return hit.raw;
    }
    for (const cand of partialCandidates) {
      const hit = normalized.find(
        (h) => h.compact.includes(cand) && !excludeCompact.some((ex) => h.compact.includes(ex))
      );
      if (hit) return hit.raw;
    }
    return '';
  };

  return {
    email: findHeader(
      ['email', 'emailaddress', 'emailid', 'mail'],
      ['email', 'mail']
    ),
    name: findHeader(
      ['fullname', 'contactname', 'name', 'leadname', 'customername', 'clientname', 'firstname'],
      ['fullname', 'contactname', 'name'],
      ['company', 'organization', 'organisation', 'business', 'domain', 'filename', 'sheetname', 'lastname']
    ),
    phone: findHeader(
      ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contactnumber', 'telephone', 'tel', 'cell', 'whatsapp'],
      ['phone', 'mobile', 'contactnumber', 'tel', 'whatsapp']
    ),
    company: findHeader(
      ['company', 'companyname', 'organization', 'organisation', 'org', 'business', 'firm'],
      ['company', 'organization', 'organisation', 'business']
    ),
    job_title: findHeader(
      ['designation', 'jobtitle', 'title', 'role', 'position'],
      ['designation', 'jobtitle', 'position']
    ),
    website: findHeader(
      ['website', 'websiteurl', 'url', 'web', 'homepage', 'site'],
      ['website', 'url']
    ),
    tags: findHeader(
      ['tags', 'tag', 'segment', 'category', 'label'],
      ['tag', 'segment']
    )
  };
}

export function buildContactImportPreview(
  headers: string[] = [],
  rawRows: string[][] = [],
  mapping: ContactColumnMapping,
  existingContacts: EmailContact[] = []
): ContactImportPreviewSummary {
  const resolveIndex = (colName: string) => {
    if (!colName) return -1;
    return headers.findIndex((h) => String(h).toLowerCase() === String(colName).toLowerCase());
  };

  const emailIdx = resolveIndex(mapping.email);
  const nameIdx = resolveIndex(mapping.name);
  const phoneIdx = resolveIndex(mapping.phone);
  const companyIdx = resolveIndex(mapping.company);
  const titleIdx = resolveIndex(mapping.job_title);
  const websiteIdx = resolveIndex(mapping.website);
  const tagsIdx = resolveIndex(mapping.tags);

  const existingEmailSet = new Set(
    existingContacts.map((c) => String(c.email || '').trim().toLowerCase()).filter(Boolean)
  );
  const seenInSheet = new Set<string>();

  const rows: PreviewContactRow[] = [];
  let validCount = 0;
  let invalidCount = 0;
  let duplicateCount = 0;
  let existingCount = 0;

  rawRows.forEach((row, idx) => {
    if (!Array.isArray(row) || row.every((cell) => String(cell ?? '').trim() === '')) {
      return;
    }

    const readCell = (colIdx: number) =>
      colIdx >= 0 && row[colIdx] !== undefined && row[colIdx] !== null ? String(row[colIdx]).trim() : '';

    const rawEmail = readCell(emailIdx);
    const rawName = readCell(nameIdx);
    const rawPhone = readCell(phoneIdx);
    const rawCompany = readCell(companyIdx);
    const rawTitle = readCell(titleIdx);
    const rawWebsite = readCell(websiteIdx);
    const rawTags = readCell(tagsIdx);

    const cleanEmail = rawEmail.toLowerCase();
    let status: 'valid' | 'invalid' | 'duplicate' = 'valid';
    let statusReason = 'Ready to import';
    let alreadyExists = false;

    if (!isValidContactEmail(cleanEmail)) {
      status = 'invalid';
      statusReason = rawEmail ? 'Invalid email format' : 'Missing email address';
      invalidCount++;
    } else if (seenInSheet.has(cleanEmail)) {
      status = 'duplicate';
      statusReason = 'Duplicate email in file (will merge)';
      duplicateCount++;
    } else {
      seenInSheet.add(cleanEmail);
      alreadyExists = existingEmailSet.has(cleanEmail);
      if (alreadyExists) {
        existingCount++;
        statusReason = 'Existing contact (will update)';
      }
      validCount++;
    }

    rows.push({
      rowNumber: idx + 1,
      name: rawName || (isValidContactEmail(cleanEmail) ? cleanEmail.split('@')[0] : ''),
      email: rawEmail,
      phone: rawPhone,
      company: rawCompany,
      job_title: rawTitle,
      website: rawWebsite,
      tags: rawTags,
      status,
      statusReason,
      alreadyExists
    });
  });

  return {
    totalRows: rows.length,
    validCount,
    invalidCount,
    duplicateCount,
    existingCount,
    rows
  };
}
