const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARACTERS = 15 * 1024 * 1024;
const MAX_PDF_PAGES = 500;
const MAX_CHUNK_CHARACTERS = 3500;
const CHUNK_OVERLAP_CHARACTERS = 250;
const MAX_CHUNKS = 10000;

const MIME_TYPES = {
  pdf: new Set(['application/pdf', 'application/x-pdf', 'application/octet-stream']),
  docx: new Set([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/octet-stream'
  ]),
  text: new Set(['text/plain', 'application/octet-stream']),
  markdown: new Set(['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream'])
};

function documentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getDocumentType(fileName, mimeType) {
  const extension = path.extname(String(fileName || '')).toLowerCase();
  const type = {
    '.pdf': 'pdf',
    '.docx': 'docx',
    '.txt': 'text',
    '.md': 'markdown',
    '.markdown': 'markdown'
  }[extension];
  if (!type) throw documentError('UNSUPPORTED_FILE_TYPE', 'Only PDF, TXT, Markdown, and DOCX files are supported.');

  const normalizedMimeType = String(mimeType || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase();
  if (!MIME_TYPES[type].has(normalizedMimeType)) {
    throw documentError('MIME_TYPE_MISMATCH', 'The uploaded file type does not match its file extension.');
  }
  return type;
}

function validateDocxArchive(buffer) {
  const searchStart = Math.max(0, buffer.length - 65557);
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= searchStart; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw documentError('INVALID_DOCX', 'The DOCX archive is invalid.');

  const entryCount = buffer.readUInt16LE(endOffset + 10);
  const directorySize = buffer.readUInt32LE(endOffset + 12);
  const directoryOffset = buffer.readUInt32LE(endOffset + 16);
  if (
    entryCount < 1
    || entryCount > 2000
    || directoryOffset + directorySize > endOffset
  ) {
    throw documentError('INVALID_DOCX', 'The DOCX archive is invalid.');
  }

  let offset = directoryOffset;
  let totalUncompressedBytes = 0;
  let hasDocumentXml = false;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > directoryOffset + directorySize || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw documentError('INVALID_DOCX', 'The DOCX archive is invalid.');
    }

    const flags = buffer.readUInt16LE(offset + 8);
    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;

    if (
      entryEnd > directoryOffset + directorySize
      || (flags & 0x0001) !== 0
      || ![0, 8].includes(compressionMethod)
      || uncompressedSize > 50 * 1024 * 1024
      || (compressedSize === 0 && uncompressedSize > 0)
      || (compressedSize > 0 && uncompressedSize / compressedSize > 200)
    ) {
      throw documentError('INVALID_DOCX', 'The DOCX archive is invalid or exceeds processing limits.');
    }

    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > 80 * 1024 * 1024) {
      throw documentError('INVALID_DOCX', 'The DOCX archive exceeds processing limits.');
    }

    const entryName = buffer
      .subarray(offset + 46, offset + 46 + nameLength)
      .toString((flags & 0x0800) !== 0 ? 'utf8' : 'latin1');
    if (entryName === 'word/document.xml') hasDocumentXml = true;
    offset = entryEnd;
  }

  if (!hasDocumentXml) throw documentError('INVALID_DOCX', 'The DOCX archive does not contain a document.');
}

function validateDocumentBuffer(buffer, { fileName, mimeType }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_DOCUMENT_BYTES) {
    throw documentError('INVALID_FILE_SIZE', 'The document is empty or exceeds the 20 MB limit.');
  }

  const type = getDocumentType(fileName, mimeType);
  if (type === 'pdf') {
    const header = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
    if (!header.includes('%PDF-')) throw documentError('INVALID_PDF', 'The PDF file signature is invalid.');
  } else if (type === 'docx') {
    if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
      throw documentError('INVALID_DOCX', 'The DOCX file signature is invalid.');
    }
    validateDocxArchive(buffer);
  } else {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (text.includes('\0')) throw new Error('NUL');
    } catch {
      throw documentError('INVALID_TEXT_ENCODING', 'Text documents must contain valid UTF-8 text.');
    }
  }

  return type;
}

function decodeHtmlText(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
      const named = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        nbsp: ' '
      };
      if (entity[0] !== '#') return named[entity.toLowerCase()] || match;
      const codePoint = entity[1].toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return '';
      return String.fromCodePoint(codePoint);
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function createSectionsFromMarkdown(text) {
  const sections = [];
  let heading = null;
  let lines = [];
  const flush = () => {
    const content = lines.join('\n').trim();
    if (content) sections.push({ text: content, heading });
    lines = [];
  };

  for (const line of text.split(/\r?\n/)) {
    const headingMatch = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      flush();
      heading = headingMatch[1].trim().slice(0, 500) || null;
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

async function extractPdfSections(buffer) {
  let loadingTask;
  let document;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: true,
      stopAtErrors: true,
      verbosity: 0
    });
    document = await loadingTask.promise;
    if (document.numPages > MAX_PDF_PAGES) {
      throw documentError('PDF_PAGE_LIMIT', 'PDF documents are limited to 500 pages.');
    }

    const sections = [];
    let totalCharacters = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const text = textContent.items
        .filter((item) => typeof item.str === 'string')
        .map((item) => item.str)
        .join(' ')
        .trim();
      if (text) {
        totalCharacters += text.length;
        if (totalCharacters > MAX_EXTRACTED_TEXT_CHARACTERS) {
          throw documentError('EXTRACTED_TEXT_LIMIT', 'The extracted document text exceeds processing limits.');
        }
        sections.push({ text, pageNumber, heading: null });
      }
      page.cleanup();
    }
    return sections;
  } catch (error) {
    if (error?.code) throw error;
    throw documentError('PDF_PARSE_FAILED', 'The PDF could not be read. Scanned PDFs require OCR, which is not enabled.');
  } finally {
    if (document) await document.destroy().catch(() => {});
    else if (loadingTask) await loadingTask.destroy().catch(() => {});
  }
}

async function extractDocxSections(buffer) {
  try {
    const mammoth = require('mammoth');
    const converted = await mammoth.convertToHtml({ buffer });
    const sections = [];
    let heading = null;
    const blockPattern = /<(h[1-6]|p|li|td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let match;
    while ((match = blockPattern.exec(converted.value)) !== null) {
      const text = decodeHtmlText(match[2]);
      if (!text) continue;
      if (/^h[1-6]$/i.test(match[1])) {
        heading = text.slice(0, 500);
      } else {
        sections.push({ text, heading, pageNumber: null });
      }
    }
    if (sections.length) return sections;

    const raw = await mammoth.extractRawText({ buffer });
    return raw.value.trim() ? [{ text: raw.value, heading: null, pageNumber: null }] : [];
  } catch (error) {
    if (error?.code) throw error;
    throw documentError('DOCX_PARSE_FAILED', 'The DOCX document could not be read.');
  }
}

async function extractDocumentBuffer(buffer, options) {
  const type = validateDocumentBuffer(buffer, options);
  let sections;

  if (type === 'pdf') {
    sections = await extractPdfSections(buffer);
  } else if (type === 'docx') {
    sections = await extractDocxSections(buffer);
  } else {
    const text = new TextDecoder('utf-8', { fatal: true })
      .decode(buffer)
      .replace(/^\uFEFF/, '');
    sections = type === 'markdown'
      ? createSectionsFromMarkdown(text)
      : [{ text: text.trim(), heading: null, pageNumber: null }];
  }

  const totalCharacters = sections.reduce((total, section) => total + section.text.length, 0);
  if (totalCharacters > MAX_EXTRACTED_TEXT_CHARACTERS) {
    throw documentError('EXTRACTED_TEXT_LIMIT', 'The extracted document text exceeds processing limits.');
  }
  if (!sections.some((section) => section.text.trim())) {
    throw documentError('NO_EXTRACTABLE_TEXT', 'No text could be extracted. Scanned PDFs require OCR, which is not enabled.');
  }
  return sections;
}

function chunkSections(sections) {
  const chunks = [];
  for (const section of sections) {
    const text = String(section.text || '').replace(/\r\n?/g, '\n').trim();
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + MAX_CHUNK_CHARACTERS, text.length);
      if (end < text.length) {
        const boundary = Math.max(
          text.lastIndexOf('\n', end),
          text.lastIndexOf(' ', end)
        );
        if (boundary > start + Math.floor(MAX_CHUNK_CHARACTERS * 0.6)) end = boundary;
      }

      const content = text.slice(start, end).trim();
      if (content) {
        chunks.push({
          content,
          pageNumber: section.pageNumber || null,
          heading: section.heading ? String(section.heading).slice(0, 500) : null,
          metadata: {}
        });
        if (chunks.length > MAX_CHUNKS) {
          throw documentError('CHUNK_LIMIT', 'The document exceeds the maximum number of searchable chunks.');
        }
      }

      if (end >= text.length) break;
      start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARACTERS);
    }
  }
  return chunks.map((chunk, index) => ({ ...chunk, chunkIndex: index }));
}

async function extractDocumentFile(filePath, options) {
  const buffer = await fs.readFile(filePath);
  return {
    type: validateDocumentBuffer(buffer, options),
    sections: await extractDocumentBuffer(buffer, options)
  };
}

module.exports = {
  MAX_DOCUMENT_BYTES,
  MAX_EXTRACTED_TEXT_CHARACTERS,
  MAX_PDF_PAGES,
  MAX_CHUNK_CHARACTERS,
  CHUNK_OVERLAP_CHARACTERS,
  MAX_CHUNKS,
  documentError,
  getDocumentType,
  validateDocumentBuffer,
  extractDocumentBuffer,
  extractDocumentFile,
  chunkSections,
  createSectionsFromMarkdown
};
