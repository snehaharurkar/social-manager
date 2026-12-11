const zlib = require('node:zlib');
const {
  validateDocumentBuffer,
  extractDocumentBuffer,
  chunkSections,
  MAX_CHUNK_CHARACTERS,
  CHUNK_OVERLAP_CHARACTERS
} = require('../../server/services/knowledge/documentProcessor');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const [fileName, source] of Object.entries(entries)) {
    const name = Buffer.from(fileName, 'utf8');
    const content = Buffer.from(source, 'utf8');
    const compressed = zlib.deflateRawSync(content);
    const checksum = crc32(content);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localParts.push(localHeader, name, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralParts.push(centralHeader, name);

    localOffset += localHeader.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(Object.keys(entries).length, 8);
  endRecord.writeUInt16LE(Object.keys(entries).length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, endRecord]);
}

function createDocxBuffer() {
  return createZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Account policy</w:t></w:r></w:p><w:p><w:r><w:t>Company policy text.</w:t></w:r></w:p></w:body></w:document>'
  });
}

function createPdfBuffer(text = 'Knowledge PDF text') {
  const content = `BT /F1 12 Tf 20 80 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

describe('Knowledge document extraction and chunking', () => {
  it('validates UTF-8 text and derives Markdown headings as metadata', async () => {
    const text = Buffer.from('# Refund policy\nRefunds are available within 30 days.', 'utf8');
    expect(validateDocumentBuffer(text, {
      fileName: 'policies.md',
      mimeType: 'text/markdown'
    })).toBe('markdown');

    const sections = await extractDocumentBuffer(text, {
      fileName: 'policies.md',
      mimeType: 'text/markdown'
    });
    expect(sections).toEqual([
      { text: 'Refunds are available within 30 days.', heading: 'Refund policy' }
    ]);
  });

  it('extracts PDF text with page metadata and rejects scanned documents without OCR', async () => {
    const extracted = await extractDocumentBuffer(createPdfBuffer(), {
      fileName: 'handbook.pdf',
      mimeType: 'application/pdf'
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0].pageNumber).toBe(1);
    expect(extracted[0].text).toContain('Knowledge PDF text');

    await expect(extractDocumentBuffer(createPdfBuffer(''), {
      fileName: 'scanned.pdf',
      mimeType: 'application/pdf'
    })).rejects.toMatchObject({ code: 'NO_EXTRACTABLE_TEXT' });
  });

  it('extracts DOCX paragraphs and retains heading metadata', async () => {
    const extracted = await extractDocumentBuffer(createDocxBuffer(), {
      fileName: 'policy.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
    expect(extracted).toEqual([
      { text: 'Company policy text.', heading: 'Account policy', pageNumber: null }
    ]);
  });

  it('rejects mismatched signatures and invalid text encoding', () => {
    expect(() => validateDocumentBuffer(Buffer.from('not a PDF'), {
      fileName: 'fake.pdf',
      mimeType: 'application/pdf'
    })).toThrow(expect.objectContaining({ code: 'INVALID_PDF' }));

    expect(() => validateDocumentBuffer(Buffer.from([0xff, 0xfe, 0xfd]), {
      fileName: 'binary.txt',
      mimeType: 'text/plain'
    })).toThrow(expect.objectContaining({ code: 'INVALID_TEXT_ENCODING' }));
  });

  it('chunks long sections within bounds with overlap and preserved source metadata', () => {
    const sourceText = `${'a'.repeat(MAX_CHUNK_CHARACTERS - 1)} ${'b'.repeat(MAX_CHUNK_CHARACTERS)}`;
    const chunks = chunkSections([{
      text: sourceText,
      heading: 'Important heading',
      pageNumber: 4
    }]);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.content.length <= MAX_CHUNK_CHARACTERS)).toBe(true);
    expect(chunks.every((chunk) => chunk.heading === 'Important heading' && chunk.pageNumber === 4)).toBe(true);
    expect(chunks[1].content.slice(0, CHUNK_OVERLAP_CHARACTERS)).toContain('a');
  });
});
