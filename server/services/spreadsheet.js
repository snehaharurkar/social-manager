const fs = require('node:fs');
const path = require('node:path');
const readXlsxModule = require('read-excel-file/node');
const writeXlsxModule = require('write-excel-file/node');
const Papa = require('papaparse');
const { isOle2Binary, parseOle2XlsMatrix, tryParseMarkupSpreadsheet } = require('./xlsParser');

const readXlsxFile = readXlsxModule.default || readXlsxModule;
const writeXlsxFile = writeXlsxModule.default || writeXlsxModule;

function hasMagicBytes(buffer, bytes) {
  if (!buffer || buffer.length < bytes.length) return false;
  return bytes.every((b, idx) => buffer[idx] === b);
}

function normalizeCell(val) {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return val;
}

function isLikelyBinaryGarbage(buffer) {
  // Reject PDF, PNG, JPG, GIF, RAR, ELF, MZ, etc.
  if (
    hasMagicBytes(buffer, [0x25, 0x50, 0x44, 0x46]) || // %PDF
    hasMagicBytes(buffer, [0x89, 0x50, 0x4e, 0x47]) || // PNG
    hasMagicBytes(buffer, [0xff, 0xd8, 0xff]) || // JPEG
    hasMagicBytes(buffer, [0x47, 0x49, 0x46, 0x38]) || // GIF
    hasMagicBytes(buffer, [0x4d, 0x5a]) // EXE/DLL
  ) {
    return true;
  }
  // Check first 512 bytes for unexpected NUL bytes when not UTF-16
  const isUtf16Le = hasMagicBytes(buffer, [0xff, 0xfe]);
  const isUtf16Be = hasMagicBytes(buffer, [0xfe, 0xff]);
  if (!isUtf16Le && !isUtf16Be) {
    const sample = buffer.subarray(0, Math.min(512, buffer.length));
    let nulCount = 0;
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) nulCount++;
    }
    if (nulCount > 2) return true;
  }
  return false;
}

/**
 * Read a .xlsx, .xls, or .csv spreadsheet into a normalized 2D matrix.
 */
async function readSpreadsheetMatrix(filePath) {
  const normalizedPath = path.isAbsolute(filePath) ? path.normalize(filePath) : path.join(process.cwd(), filePath);
  if (!fs.existsSync(normalizedPath)) {
    throw new Error('Spreadsheet file not found on disk.');
  }

  const fileBuffer = fs.readFileSync(normalizedPath);
  if (!fileBuffer || fileBuffer.length === 0) {
    throw new Error('The uploaded spreadsheet file is empty.');
  }

  const ext = path.extname(normalizedPath).toLowerCase();
  if (ext && !/\.(xlsx|xlsm|xls|csv|tsv|txt)$/i.test(ext)) {
    throw new Error(`Unsupported file format (${ext}). Upload a valid .xlsx, .xls, or .csv file.`);
  }

  // 1. Legacy binary OLE2 (.xls)
  if (isOle2Binary(fileBuffer)) {
    return parseOle2XlsMatrix(fileBuffer);
  }

  // 2. Modern OpenXML (.xlsx / .xlsm ZIP archive)
  const isZipXlsx = hasMagicBytes(fileBuffer, [0x50, 0x4b]);
  if (isZipXlsx || ext === '.xlsx' || ext === '.xlsm') {
    if (!isZipXlsx) {
      throw new Error('The uploaded .xlsx file appears corrupted or is not a valid Excel workbook.');
    }
    let sheets;
    try {
      sheets = await readXlsxFile(fileBuffer);
    } catch (err) {
      throw new Error(`Could not read Excel workbook: ${err.message || 'invalid .xlsx structure'}`);
    }
    if (!Array.isArray(sheets) || sheets.length === 0) {
      throw new Error('The uploaded Excel workbook contains no sheets.');
    }

    const firstSheet = sheets[0];
    const rawMatrix = (firstSheet.data || []).map((row) =>
      Array.isArray(row) ? row.map(normalizeCell) : []
    );

    return {
      sheetName: firstSheet.sheet || 'Sheet1',
      sheetNames: sheets.map((s, idx) => s.sheet || `Sheet${idx + 1}`),
      rawMatrix
    };
  }

  if (isLikelyBinaryGarbage(fileBuffer)) {
    throw new Error('Invalid or corrupted spreadsheet file. Please upload a valid .xlsx, .xls, or .csv file.');
  }

  // 3. Text-based spreadsheets: HTML/XML .xls exports, UTF-16 TSV/CSV, or UTF-8 CSV
  let text;
  if (hasMagicBytes(fileBuffer, [0xff, 0xfe])) {
    text = fileBuffer.subarray(2).toString('utf16le');
  } else {
    text = fileBuffer.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
  }

  const markupParsed = tryParseMarkupSpreadsheet(text);
  if (markupParsed) {
    return markupParsed;
  }

  const parsed = Papa.parse(text, {
    skipEmptyLines: false
  });

  if (parsed.errors && parsed.errors.length > 0 && (!parsed.data || parsed.data.length === 0)) {
    throw new Error(`Failed to parse CSV file: ${parsed.errors[0].message}`);
  }

  const rawMatrix = (parsed.data || []).map((row) =>
    Array.isArray(row) ? row.map(normalizeCell) : []
  );

  return {
    sheetName: 'CSV',
    sheetNames: ['CSV'],
    rawMatrix
  };
}

function sanitizeSheetName(name) {
  const cleaned = String(name || 'Sheet1').replace(/[\[\]*?:/\\]/g, '_').trim();
  return (cleaned || 'Sheet1').slice(0, 31);
}

function toWriteCell(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' || typeof val === 'boolean' || val instanceof Date) {
    return val;
  }
  return String(val);
}

/**
 * Serialize an array of plain objects into an .xlsx Buffer using write-excel-file.
 */
async function writeObjectsToXlsxBuffer(rows, sheetName = 'Sheet1', defaultHeaders = null) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const headers =
    safeRows.length > 0
      ? Object.keys(safeRows[0])
      : Array.isArray(defaultHeaders) && defaultHeaders.length > 0
        ? defaultHeaders
        : ['Status'];

  const headerRow = headers.map((h) => ({
    value: String(h),
    fontWeight: 'bold'
  }));

  const dataRows =
    safeRows.length > 0
      ? safeRows.map((obj) => headers.map((h) => toWriteCell(obj[h])))
      : defaultHeaders && defaultHeaders.length > 0
        ? []
        : [['No records found']];

  const sheetData = [headerRow, ...dataRows];
  return await writeXlsxFile(sheetData, {
    sheet: sanitizeSheetName(sheetName),
    dateFormat: 'yyyy-mm-dd hh:mm:ss' // required as soon as any cell is a Date
  }).toBuffer();
}

module.exports = {
  readSpreadsheetMatrix,
  writeObjectsToXlsxBuffer
};
