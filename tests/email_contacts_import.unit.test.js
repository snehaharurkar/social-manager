const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const writeXlsxFile = require('write-excel-file/node');
const { readSpreadsheetMatrix } = require('../server/services/spreadsheet');
const {
  extractSpreadsheetHeaderAndRows,
  autoDetectContactMapping
} = require('../server/services/emailContacts');

/**
 * Builds a minimal valid OLE2 CFB + BIFF8 .xls binary buffer for testing.
 */
function buildMinimalBiff8XlsBuffer(rows, sheetName = 'Leads') {
  const biffChunks = [];
  const pushRec = (opcode, payload) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16LE(opcode, 0);
    hdr.writeUInt16LE(payload.length, 2);
    biffChunks.push(hdr, payload);
  };

  // Globals BOF (substream = 0x0005)
  const bofGlobal = Buffer.alloc(16);
  bofGlobal.writeUInt16LE(0x0600, 0);
  bofGlobal.writeUInt16LE(0x0005, 2);
  pushRec(0x0809, bofGlobal);

  // Placeholder BOUNDSHEET (we will patch lbPlyPos after calculating offset)
  const nameBuf = Buffer.from(sheetName, 'latin1');
  const boundsheetPayload = Buffer.alloc(8 + nameBuf.length);
  boundsheetPayload.writeUInt32LE(0, 0); // patched below
  boundsheetPayload.writeUInt16LE(0, 4);
  boundsheetPayload.writeUInt8(nameBuf.length, 6);
  boundsheetPayload.writeUInt8(0, 7); // compressed latin1
  nameBuf.copy(boundsheetPayload, 8);
  const boundsheetIdx = biffChunks.length;
  pushRec(0x0085, boundsheetPayload);

  // Globals EOF
  pushRec(0x000a, Buffer.alloc(0));

  const wsOffset = biffChunks.reduce((sum, b) => sum + b.length, 0);
  boundsheetPayload.writeUInt32LE(wsOffset, 0);

  // Worksheet BOF (substream = 0x0010)
  const bofWs = Buffer.alloc(16);
  bofWs.writeUInt16LE(0x0600, 0);
  bofWs.writeUInt16LE(0x0010, 2);
  pushRec(0x0809, bofWs);

  rows.forEach((row, rIdx) => {
    row.forEach((cell, cIdx) => {
      if (cell === '' || cell === null || cell === undefined) return;
      if (typeof cell === 'number') {
        const numBuf = Buffer.alloc(14);
        numBuf.writeUInt16LE(rIdx, 0);
        numBuf.writeUInt16LE(cIdx, 2);
        numBuf.writeUInt16LE(0, 4);
        numBuf.writeDoubleLE(cell, 6);
        pushRec(0x0203, numBuf);
      } else {
        const strBytes = Buffer.from(String(cell), 'latin1');
        const lblBuf = Buffer.alloc(9 + strBytes.length);
        lblBuf.writeUInt16LE(rIdx, 0);
        lblBuf.writeUInt16LE(cIdx, 2);
        lblBuf.writeUInt16LE(0, 4);
        lblBuf.writeUInt16LE(strBytes.length, 6);
        lblBuf.writeUInt8(0, 8); // latin1
        strBytes.copy(lblBuf, 9);
        pushRec(0x0204, lblBuf);
      }
    });
  });

  // Worksheet EOF
  pushRec(0x000a, Buffer.alloc(0));

  const wbStream = Buffer.concat(biffChunks);
  const sectorSize = 512;
  const wbSectorsNeeded = Math.max(8, Math.ceil(wbStream.length / sectorSize));
  const paddedWb = Buffer.alloc(wbSectorsNeeded * sectorSize);
  wbStream.copy(paddedWb, 0);

  // Layout:
  // Header (512 bytes)
  // Sector 0: FAT
  // Sector 1: Directory
  // Sectors 2 .. 2+wbSectorsNeeded-1: Workbook stream
  const totalSectors = 2 + wbSectorsNeeded;
  const fileBuf = Buffer.alloc((1 + totalSectors) * sectorSize);

  // CFB Header
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(fileBuf, 0);
  fileBuf.writeUInt16LE(0x003e, 0x18); // minor version
  fileBuf.writeUInt16LE(0x0003, 0x1a); // major version 3
  fileBuf.writeUInt16LE(0xfffe, 0x1c); // byte order
  fileBuf.writeUInt16LE(9, 0x1e); // sector shift (512)
  fileBuf.writeUInt16LE(6, 0x20); // mini sector shift (64)
  fileBuf.writeUInt32LE(1, 0x2c); // 1 FAT sector
  fileBuf.writeUInt32LE(1, 0x30); // dir start sector = 1
  fileBuf.writeUInt32LE(4096, 0x38); // mini cutoff
  fileBuf.writeUInt32LE(0xfffffffe, 0x3c); // no minifat
  fileBuf.writeUInt32LE(0xfffffffe, 0x44); // no difat
  for (let i = 0; i < 109; i++) {
    fileBuf.writeUInt32LE(i === 0 ? 0 : 0xffffffff, 0x4c + i * 4);
  }

  // FAT sector (sector 0 -> file offset 512)
  const fatOff = sectorSize;
  for (let i = 0; i < 128; i++) {
    fileBuf.writeUInt32LE(0xffffffff, fatOff + i * 4);
  }
  fileBuf.writeUInt32LE(0xfffffffd, fatOff + 0 * 4); // FATSECT
  fileBuf.writeUInt32LE(0xfffffffe, fatOff + 1 * 4); // Directory ENDOFCHAIN
  for (let s = 0; s < wbSectorsNeeded; s++) {
    const next = s === wbSectorsNeeded - 1 ? 0xfffffffe : 2 + s + 1;
    fileBuf.writeUInt32LE(next, fatOff + (2 + s) * 4);
  }

  // Directory sector (sector 1 -> file offset 1024)
  const dirOff = 2 * sectorSize;
  const writeDirEntry = (idx, name, type, startSector, size) => {
    const off = dirOff + idx * 128;
    const u16 = Buffer.from(name, 'utf16le');
    u16.copy(fileBuf, off);
    fileBuf.writeUInt16LE(u16.length + 2, off + 0x40);
    fileBuf.writeUInt8(type, off + 0x42);
    fileBuf.writeUInt32LE(0xffffffff, off + 0x44);
    fileBuf.writeUInt32LE(0xffffffff, off + 0x48);
    fileBuf.writeUInt32LE(idx === 0 ? 1 : 0xffffffff, off + 0x4c);
    fileBuf.writeUInt32LE(startSector, off + 0x74);
    fileBuf.writeUInt32LE(size, off + 0x78);
  };
  writeDirEntry(0, 'Root Entry', 5, 0xfffffffe, 0);
  writeDirEntry(1, 'Workbook', 2, 2, wbStream.length);

  // Workbook stream starting at sector 2 (file offset 1536)
  paddedWb.copy(fileBuf, 3 * sectorSize);
  return fileBuf;
}

describe('Excel and CSV spreadsheet parsing & intelligent column mapping', () => {
  let tmpDir;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-import-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses a real .xlsx file with multiple worksheets using the first worksheet', async () => {
    const xlsxPath = path.join(tmpDir, 'contacts_multi.xlsx');
    const sheet1 = [
      [{ value: 'Contact Name' }, { value: 'E-mail' }, { value: 'Contact Number' }, { value: 'Organization' }, { value: 'Designation' }, { value: 'Website' }],
      [{ value: 'Ada Lovelace' }, { value: 'ada@example.com' }, { value: '555-0101' }, { value: 'Analytical Engines' }, { value: 'Lead Engineer' }, { value: 'https://ada.dev' }],
      [{ value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' }], // empty row
      [{ value: 'Grace Hopper' }, { value: 'grace@example.com' }, { value: '555-0102' }, { value: 'US Navy' }, { value: 'Rear Admiral' }, { value: 'https://hopper.org' }],
      [{ value: 'Duplicate Ada' }, { value: 'ADA@example.com' }, { value: '555-0101' }, { value: 'Analytical Engines' }, { value: 'CTO' }, { value: '' }],
      [{ value: 'No Email User' }, { value: '' }, { value: '555-0199' }, { value: 'Acme' }, { value: 'Manager' }, { value: '' }]
    ];
    const sheet2 = [
      [{ value: 'OtherSheetCol' }, { value: 'Email' }],
      [{ value: 'Ignore Me' }, { value: 'second-sheet@example.com' }]
    ];

    const buf = await writeXlsxFile([
      { sheet: 'PrimaryContacts', data: sheet1 },
      { sheet: 'SecondarySheet', data: sheet2 }
    ]).toBuffer();
    fs.writeFileSync(xlsxPath, buf);

    const parsed = await readSpreadsheetMatrix(xlsxPath);
    expect(parsed.sheetName).toBe('PrimaryContacts');
    expect(parsed.sheetNames).toEqual(['PrimaryContacts', 'SecondarySheet']);

    const { headers, rows, emptyRowsSkipped } = extractSpreadsheetHeaderAndRows(parsed.rawMatrix);
    expect(headers).toEqual(['Contact Name', 'E-mail', 'Contact Number', 'Organization', 'Designation', 'Website']);
    expect(emptyRowsSkipped).toBe(1);
    expect(rows).toHaveLength(4);

    const map = autoDetectContactMapping(headers);
    expect(map.name).toBe('Contact Name');
    expect(map.email).toBe('E-mail');
    expect(map.phone).toBe('Contact Number');
    expect(map.company).toBe('Organization');
    expect(map.job_title).toBe('Designation');
    expect(map.website).toBe('Website');
  });

  it('parses a real binary OLE2 BIFF8 .xls file with headers', async () => {
    const xlsPath = path.join(tmpDir, 'legacy_contacts.xls');
    const xlsBuf = buildMinimalBiff8XlsBuffer([
      ['Full Name', 'Email Address', 'Mobile', 'Company'],
      ['Alan Turing', 'alan@bletchley.org', '4412345678', 'Bletchley Park'],
      ['Margaret Hamilton', 'margaret@nasa.gov', '6175551234', 'MIT Draper Lab']
    ], 'LegacySheet');
    fs.writeFileSync(xlsPath, xlsBuf);

    const parsed = await readSpreadsheetMatrix(xlsPath);
    expect(parsed.sheetName).toBe('LegacySheet');
    const { headers, rows } = extractSpreadsheetHeaderAndRows(parsed.rawMatrix);
    expect(headers).toEqual(['Full Name', 'Email Address', 'Mobile', 'Company']);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(['Alan Turing', 'alan@bletchley.org', '4412345678', 'Bletchley Park']);

    const map = autoDetectContactMapping(headers);
    expect(map.name).toBe('Full Name');
    expect(map.email).toBe('Email Address');
    expect(map.phone).toBe('Mobile');
    expect(map.company).toBe('Company');
  });

  it('parses an HTML-table .xls export and a .csv file with leading empty rows', async () => {
    const htmlXlsPath = path.join(tmpDir, 'export.xls');
    fs.writeFileSync(
      htmlXlsPath,
      '<table><tr><th>Name</th><th>Email</th><th>Job Title</th></tr><tr><td>Linus</td><td>linus@kernel.org</td><td>Creator</td></tr></table>',
      'utf8'
    );
    const parsedHtml = await readSpreadsheetMatrix(htmlXlsPath);
    const htmlRes = extractSpreadsheetHeaderAndRows(parsedHtml.rawMatrix);
    expect(htmlRes.headers).toEqual(['Name', 'Email', 'Job Title']);
    expect(htmlRes.rows).toEqual([['Linus', 'linus@kernel.org', 'Creator']]);

    const csvPath = path.join(tmpDir, 'leads.csv');
    fs.writeFileSync(
      csvPath,
      '\n\nCompany,Email,First Name,Phone,URL\nAcme,sam@acme.io,Sam,9998887776,https://acme.io\n',
      'utf8'
    );
    const parsedCsv = await readSpreadsheetMatrix(csvPath);
    const csvRes = extractSpreadsheetHeaderAndRows(parsedCsv.rawMatrix);
    expect(csvRes.headers).toEqual(['Company', 'Email', 'First Name', 'Phone', 'URL']);
    const csvMap = autoDetectContactMapping(csvRes.headers);
    expect(csvMap.company).toBe('Company');
    expect(csvMap.email).toBe('Email');
    expect(csvMap.name).toBe('First Name');
    expect(csvMap.phone).toBe('Phone');
    expect(csvMap.website).toBe('URL');
  });

  it('rejects invalid file formats and empty files with clear errors', async () => {
    const pdfPath = path.join(tmpDir, 'fake.pdf');
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n...'));
    await expect(readSpreadsheetMatrix(pdfPath)).rejects.toThrow(/Unsupported file format/i);

    const badXlsxPath = path.join(tmpDir, 'corrupt.xlsx');
    fs.writeFileSync(badXlsxPath, Buffer.from('not-a-zip-file'));
    await expect(readSpreadsheetMatrix(badXlsxPath)).rejects.toThrow(/corrupted or is not a valid Excel workbook/i);

    const emptyCsvPath = path.join(tmpDir, 'empty.csv');
    fs.writeFileSync(emptyCsvPath, '');
    await expect(readSpreadsheetMatrix(emptyCsvPath)).rejects.toThrow(/empty/i);
  });
});
