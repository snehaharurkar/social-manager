import readXlsxFile from 'read-excel-file/universal';
import Papa from 'papaparse';
import type { ParsedSheetPreview } from '../types';

export interface ColumnMapping {
  nameCol: string;
  phoneCol: string;
  emailCol: string;
  interestCol: string;
  notesCol: string;
  consentCol: string;
  companyCol?: string;
  sourceCol?: string;
}

export interface RawSpreadsheetData {
  fileName: string;
  sheetName: string;
  rawMatrix: any[][];
}

function hasMagicBytes(view: Uint8Array, bytes: number[]): boolean {
  if (view.length < bytes.length) return false;
  return bytes.every((b, idx) => view[idx] === b);
}

function normalizeCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

/**
 * Normalize phone numbers to E.164 format consistently with the backend.
 */
export function normalizePhoneNumber(phone: string): string {
  if (!phone) return '';
  const str = String(phone).trim();
  const digitsOnly = str.replace(/[^0-9]/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return '';
  }
  let formatted = str.replace(/[^0-9+]/g, '');
  if (!formatted.startsWith('+')) {
    if (digitsOnly.length === 10 && /^[6-9]/.test(digitsOnly)) {
      formatted = `+91${digitsOnly}`;
    } else {
      formatted = `+${digitsOnly}`;
    }
  }
  return formatted;
}

/**
 * Parse a .xlsx or .csv file into a 2D cell matrix using maintained, vulnerability-free parsers.
 */
export async function parseSpreadsheetFile(file: File): Promise<RawSpreadsheetData> {
  const buffer = await file.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('The selected spreadsheet file is empty.');
  }

  const headerBytes = new Uint8Array(buffer.slice(0, 8));

  // Legacy OLE2 binary .xls (D0 CF 11 E0)
  if (hasMagicBytes(headerBytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new Error(
      'Legacy binary .xls (Excel 97-2003) files are not supported. Please save or export the file as .xlsx or .csv and upload again.'
    );
  }

  const lowerName = file.name.toLowerCase();
  const isZipXlsx = hasMagicBytes(headerBytes, [0x50, 0x4b]);

  if (isZipXlsx || lowerName.endsWith('.xlsx') || lowerName.endsWith('.xlsm')) {
    const sheets = await readXlsxFile(buffer);
    if (!Array.isArray(sheets) || sheets.length === 0) {
      throw new Error('The selected Excel workbook contains no sheets.');
    }

    const firstSheet = sheets[0];
    const rawMatrix = (firstSheet.data || []).map((row) =>
      Array.isArray(row) ? row.map(normalizeCell) : []
    );

    if (rawMatrix.length === 0) {
      throw new Error('The selected spreadsheet contains no data.');
    }

    return {
      fileName: file.name,
      sheetName: firstSheet.sheet || 'Sheet1',
      rawMatrix
    };
  }

  // CSV / text spreadsheet parsing via PapaParse
  let text = new TextDecoder('utf-8').decode(buffer);
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const parsed = Papa.parse<string[]>(text, {
    skipEmptyLines: false
  });

  if (parsed.errors && parsed.errors.length > 0 && (!parsed.data || parsed.data.length === 0)) {
    throw new Error(`Failed to parse CSV: ${parsed.errors[0].message}`);
  }

  const rawMatrix = (parsed.data || []).map((row) =>
    Array.isArray(row) ? row.map(normalizeCell) : []
  );

  if (rawMatrix.length === 0) {
    throw new Error('The selected CSV file contains no data.');
  }

  return {
    fileName: file.name,
    sheetName: 'CSV',
    rawMatrix
  };
}

/**
 * Inspect a 2D spreadsheet matrix, auto-detect header & column mapping, validate phone numbers,
 * and detect duplicate numbers or opt-outs.
 */
export function buildSheetPreview(
  raw: RawSpreadsheetData,
  customMapping?: Partial<ColumnMapping> | null
): ParsedSheetPreview {
  const { fileName, sheetName, rawMatrix } = raw;

  // Locate header row (first row within top 10 with at least 2 non-empty values, else row 0)
  let headerIndex = 0;
  for (let i = 0; i < Math.min(rawMatrix.length, 10); i++) {
    const row = rawMatrix[i];
    if (Array.isArray(row) && row.filter((c) => String(c || '').trim() !== '').length >= 2) {
      headerIndex = i;
      break;
    }
  }

  const headerRow = rawMatrix[headerIndex] || [];
  const detectedColumns: string[] = [];
  const colIndexMap: Record<string, number> = {};

  headerRow.forEach((col, idx) => {
    const str = String(col || '').trim();
    let cleanName = str || `Column_${idx + 1}`;
    if (detectedColumns.includes(cleanName)) {
      cleanName = `${cleanName}_${idx + 1}`;
    }
    detectedColumns.push(cleanName);
    colIndexMap[cleanName] = idx;
  });

  const findBestCol = (candidates: string[]) => {
    for (const cand of candidates) {
      const match = detectedColumns.find((c) => {
        const clean = c.toLowerCase().replace(/[_\s-]+/g, '');
        return clean === cand || clean.includes(cand);
      });
      if (match) return match;
    }
    return '';
  };

  const suggestedMapping: ColumnMapping = {
    nameCol: findBestCol(['name', 'fullname', 'contactname', 'leadname', 'student', 'candidate', 'client', 'customer']),
    phoneCol: findBestCol(['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactnumber', 'cell', 'whatsapp', 'tel']),
    emailCol: findBestCol(['email', 'mail', 'emailaddress', 'emailid']),
    interestCol: findBestCol(['interest', 'course', 'service', 'subject', 'program', 'topic', 'inquiry', 'query', 'product']),
    notesCol: findBestCol(['notes', 'remark', 'remarks', 'comment', 'description', 'message']),
    consentCol: findBestCol(['consent', 'permission', 'optin', 'agree', 'allowcall', 'status']),
    companyCol: findBestCol(['company', 'organization', 'business', 'firm', 'school', 'college']),
    sourceCol: findBestCol(['source', 'leadsource', 'platform', 'channel', 'origin'])
  };

  const activeMapping: ColumnMapping = customMapping
    ? { ...suggestedMapping, ...customMapping }
    : suggestedMapping;

  // Sample preview rows (top 5 non-empty rows)
  const sampleRows: Array<Record<string, string>> = [];
  const dataRows = rawMatrix.slice(headerIndex + 1);
  for (const rawR of dataRows) {
    if (sampleRows.length >= 5) break;
    if (Array.isArray(rawR) && rawR.some((c) => String(c || '').trim() !== '')) {
      const rowObj: Record<string, string> = {};
      detectedColumns.forEach((col, idx) => {
        rowObj[col] = rawR[idx] !== undefined ? String(rawR[idx]).trim() : '';
      });
      sampleRows.push(rowObj);
    }
  }

  const parsedRows: any[] = [];
  let validCallableCount = 0;
  let invalidPhoneCount = 0;
  let duplicateCount = 0;
  let optOutCount = 0;
  const seenPhones = new Set<string>();

  const getVal = (rawR: any[], colName?: string) => {
    if (!colName) return '';
    const idx = colIndexMap[colName];
    return idx !== undefined && rawR[idx] !== undefined ? String(rawR[idx]).trim() : '';
  };

  const mappedColSet = new Set(Object.values(activeMapping).filter(Boolean) as string[]);

  dataRows.forEach((rawR, rIdx) => {
    if (!Array.isArray(rawR) || !rawR.some((c) => String(c || '').trim() !== '')) return;

    const rawPhone = getVal(rawR, activeMapping.phoneCol);
    const rawName = getVal(rawR, activeMapping.nameCol);
    const rawEmail = getVal(rawR, activeMapping.emailCol);
    const rawCompany = getVal(rawR, activeMapping.companyCol);
    const rawInterest = getVal(rawR, activeMapping.interestCol);
    const rawSource = getVal(rawR, activeMapping.sourceCol);
    const rawNotes = getVal(rawR, activeMapping.notesCol);
    const rawConsent = getVal(rawR, activeMapping.consentCol);

    if (!rawName && !rawPhone && !rawEmail && !rawInterest) return;

    const customFields: Record<string, string> = {};
    detectedColumns.forEach((col) => {
      if (!mappedColSet.has(col)) {
        const val = getVal(rawR, col);
        if (val) customFields[col] = val;
      }
    });

    const formattedPhone = normalizePhoneNumber(rawPhone);
    let isCallable = true;
    let exclusionReason: string | null = null;

    if (!formattedPhone) {
      isCallable = false;
      exclusionReason = 'Invalid or missing phone number';
      invalidPhoneCount++;
    }

    if (isCallable && activeMapping.consentCol) {
      const cLower = rawConsent.toLowerCase();
      if (['no', 'false', '0', 'denied', 'optout', 'opt-out', 'refused'].includes(cLower)) {
        isCallable = false;
        exclusionReason = 'Opted out / Consent denied';
        optOutCount++;
      }
    }

    if (isCallable) {
      if (seenPhones.has(formattedPhone)) {
        isCallable = false;
        exclusionReason = 'Duplicate phone number in spreadsheet';
        duplicateCount++;
      } else {
        seenPhones.add(formattedPhone);
        validCallableCount++;
      }
    }

    parsedRows.push({
      rowNumber: rIdx + headerIndex + 2,
      rowIndex: rIdx + headerIndex + 2,
      name: rawName || `Contact #${rIdx + 1}`,
      phone_number: formattedPhone || rawPhone || 'Missing',
      phone: formattedPhone || rawPhone || 'Missing',
      rawPhone,
      email: rawEmail,
      company: rawCompany,
      interest: rawInterest || 'General Inquiry',
      lead_source: rawSource || 'spreadsheet',
      notes: rawNotes,
      consent: rawConsent || 'Yes',
      custom_fields: customFields,
      is_callable: isCallable,
      exclusion_reason: exclusionReason
    });
  });

  return {
    success: true,
    fileName,
    storedFileName: fileName,
    filePath: fileName,
    sheetName,
    totalRows: parsedRows.length,
    validCallableLeads: validCallableCount,
    excludedLeadsCount: parsedRows.length - validCallableCount,
    missingPhoneCount: invalidPhoneCount,
    missingConsentCount: optOutCount,
    duplicateCount,
    skippedRowsCount: 0,
    detectedColumns,
    headerRowIndex: headerIndex,
    suggestedMapping: {
      nameCol: suggestedMapping.nameCol,
      phoneCol: suggestedMapping.phoneCol,
      emailCol: suggestedMapping.emailCol,
      interestCol: suggestedMapping.interestCol,
      notesCol: suggestedMapping.notesCol,
      consentCol: suggestedMapping.consentCol
    },
    currentMapping: {
      nameCol: activeMapping.nameCol,
      phoneCol: activeMapping.phoneCol,
      emailCol: activeMapping.emailCol,
      interestCol: activeMapping.interestCol,
      notesCol: activeMapping.notesCol,
      consentCol: activeMapping.consentCol
    },
    sampleRows,
    parsedRows,
    validLeads: parsedRows
  };
}
