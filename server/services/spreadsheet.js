const fs = require('node:fs');
const path = require('node:path');
const readXlsxModule = require('read-excel-file/node');
const writeXlsxModule = require('write-excel-file/node');
const Papa = require('papaparse');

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

/**
 * Read a .xlsx or .csv spreadsheet into a normalized 2D matrix.
 * Replaces vulnerable SheetJS (xlsx) parsing with read-excel-file + papaparse.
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

  // Legacy binary OLE2 (.xls) magic header: D0 CF 11 E0 A1 B1 1A E1
  if (hasMagicBytes(fileBuffer, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new Error(
      'Legacy binary .xls (Excel 97-2003) format is not supported. Please save or export your file as .xlsx or .csv and upload again.'
    );
  }

  const ext = path.extname(normalizedPath).toLowerCase();
  const isZipXlsx = hasMagicBytes(fileBuffer, [0x50, 0x4b]);

  if (isZipXlsx || ext === '.xlsx' || ext === '.xlsm') {
    const sheets = await readXlsxFile(fileBuffer);
    if (!Array.isArray(sheets) || sheets.length === 0) {
      throw new Error('The uploaded Excel workbook contains no sheets.');
    }

    const firstSheet = sheets[0];
    const rawMatrix = (firstSheet.data || []).map((row) =>
      Array.isArray(row) ? row.map(normalizeCell) : []
    );

    return {
      sheetName: firstSheet.sheet || 'Sheet1',
      rawMatrix
    };
  }

  // CSV / TSV / text-based spreadsheet fallback
  let text = fileBuffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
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
    sheet: sanitizeSheetName(sheetName)
  }).toBuffer();
}

module.exports = {
  readSpreadsheetMatrix,
  writeObjectsToXlsxBuffer
};
