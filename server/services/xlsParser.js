/**
 * Zero-dependency OLE2 Compound File Binary (CFB) + BIFF8 (.xls) and HTML/XML .xls parser.
 * Extracts the first worksheet into a normalized 2D cell matrix.
 */

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

function isOle2Binary(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 512) return false;
  return OLE2_MAGIC.every((b, idx) => buffer[idx] === b);
}

function decodeRkNumber(rk) {
  const isInt = (rk & 0x02) !== 0;
  const div100 = (rk & 0x01) !== 0;
  let num;
  if (isInt) {
    num = rk >> 2;
  } else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(rk & 0xfffffffc, 4);
    num = buf.readDoubleLE(0);
  }
  return div100 ? num / 100 : num;
}

function readCfbStream(buffer) {
  const sectorShift = buffer.readUInt16LE(0x1e);
  const miniSectorShift = buffer.readUInt16LE(0x20);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const dirStartSector = buffer.readUInt32LE(0x30);
  const miniCutoff = buffer.readUInt32LE(0x38);
  const miniFatStart = buffer.readUInt32LE(0x3c);
  const miniFatCount = buffer.readUInt32LE(0x40);
  const difatStart = buffer.readUInt32LE(0x44);
  const difatCount = buffer.readUInt32LE(0x48);

  const sectorOffset = (sect) => (sect + 1) * sectorSize;

  // Collect FAT sector IDs from header (109 entries) + DIFAT chain
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const s = buffer.readUInt32LE(0x4c + i * 4);
    if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
  }
  let difSect = difatStart;
  for (let d = 0; d < difatCount && difSect !== FREESECT && difSect !== ENDOFCHAIN; d++) {
    const off = sectorOffset(difSect);
    if (off + sectorSize > buffer.length) break;
    const perSector = sectorSize / 4 - 1;
    for (let i = 0; i < perSector; i++) {
      const s = buffer.readUInt32LE(off + i * 4);
      if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
    }
    difSect = buffer.readUInt32LE(off + perSector * 4);
  }

  // Build FAT table
  const fat = [];
  for (const s of fatSectors) {
    const off = sectorOffset(s);
    if (off + sectorSize > buffer.length) break;
    for (let i = 0; i < sectorSize; i += 4) {
      fat.push(buffer.readUInt32LE(off + i));
    }
  }

  const readChain = (startSector, maxLen = Infinity) => {
    const chunks = [];
    const seen = new Set();
    let cur = startSector;
    let total = 0;
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < fat.length && !seen.has(cur) && total < maxLen) {
      seen.add(cur);
      const off = sectorOffset(cur);
      if (off + sectorSize > buffer.length) break;
      const take = Math.min(sectorSize, maxLen - total);
      chunks.push(buffer.subarray(off, off + take));
      total += take;
      cur = fat[cur];
    }
    return Buffer.concat(chunks);
  };

  // Read Directory stream
  const dirBuf = readChain(dirStartSector);
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const cbName = dirBuf.readUInt16LE(off + 0x40);
    const nameLen = Math.max(0, Math.min(64, cbName) - 2);
    const name = dirBuf.subarray(off, off + nameLen).toString('utf16le');
    const type = dirBuf.readUInt8(off + 0x42);
    const startSector = dirBuf.readUInt32LE(off + 0x74);
    const size = dirBuf.readUInt32LE(off + 0x78);
    entries.push({ name, type, startSector, size });
  }

  const rootEntry = entries.find((e) => e.type === 5) || entries[0];
  const wbEntry = entries.find((e) => e.type === 2 && /^(Workbook|Book)$/i.test(e.name));
  if (!wbEntry) {
    throw new Error('Could not locate Workbook stream inside .xls file.');
  }

  if (wbEntry.size < miniCutoff && rootEntry && miniFatCount > 0 && miniFatStart !== ENDOFCHAIN) {
    const miniStream = readChain(rootEntry.startSector, rootEntry.size);
    const miniFatBuf = readChain(miniFatStart);
    const miniFat = [];
    for (let i = 0; i < miniFatBuf.length; i += 4) {
      miniFat.push(miniFatBuf.readUInt32LE(i));
    }
    const chunks = [];
    const seen = new Set();
    let cur = wbEntry.startSector;
    let total = 0;
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < miniFat.length && !seen.has(cur) && total < wbEntry.size) {
      seen.add(cur);
      const off = cur * miniSectorSize;
      const take = Math.min(miniSectorSize, wbEntry.size - total);
      if (off + take > miniStream.length) break;
      chunks.push(miniStream.subarray(off, off + take));
      total += take;
      cur = miniFat[cur];
    }
    return Buffer.concat(chunks);
  }

  return readChain(wbEntry.startSector, wbEntry.size);
}

function parseBiffRecords(stream) {
  const records = [];
  let pos = 0;
  while (pos + 4 <= stream.length) {
    const opcode = stream.readUInt16LE(pos);
    const len = stream.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + len > stream.length) break;
    records.push({
      opcode,
      offset: pos - 4,
      data: stream.subarray(pos, pos + len)
    });
    pos += len;
  }
  return records;
}

/**
 * Decode BIFF8 SST (0x00FC) + following CONTINUE (0x003C) records.
 */
function parseSstRecords(records, startIndex) {
  const first = records[startIndex];
  const segments = [first.data];
  let idx = startIndex + 1;
  while (idx < records.length && records[idx].opcode === 0x003c) {
    segments.push(records[idx].data);
    idx++;
  }

  let segIdx = 0;
  let segPos = 8; // skip cstTotal (4) + cstUnique (4)
  if (segments[0].length < 8) return { strings: [], nextIndex: idx };

  const uniqueCount = segments[0].readUInt32LE(4);
  const strings = [];

  const ensureBytes = (n) => {
    while (segIdx < segments.length && segPos >= segments[segIdx].length) {
      segIdx++;
      segPos = 0;
    }
    return segIdx < segments.length && segPos + n <= segments[segIdx].length;
  };

  const readUInt8 = () => {
    ensureBytes(1);
    return segments[segIdx].readUInt8(segPos++);
  };

  const readUInt16 = () => {
    if (ensureBytes(2)) {
      const v = segments[segIdx].readUInt16LE(segPos);
      segPos += 2;
      return v;
    }
    const b0 = readUInt8();
    const b1 = readUInt8();
    return b0 | (b1 << 8);
  };

  const readUInt32 = () => {
    const lo = readUInt16();
    const hi = readUInt16();
    return (lo | (hi << 16)) >>> 0;
  };

  const skipBytes = (count) => {
    let rem = count;
    while (rem > 0 && segIdx < segments.length) {
      const avail = segments[segIdx].length - segPos;
      if (avail <= 0) {
        segIdx++;
        segPos = 0;
        continue;
      }
      const take = Math.min(avail, rem);
      segPos += take;
      rem -= take;
    }
  };

  for (let s = 0; s < uniqueCount; s++) {
    if (!ensureBytes(3)) break;
    const cch = readUInt16();
    const flags = readUInt8();
    let isUnicode = (flags & 0x01) !== 0;
    const hasPhonetic = (flags & 0x04) !== 0;
    const hasRichText = (flags & 0x08) !== 0;

    const cRun = hasRichText ? readUInt16() : 0;
    const cbExtRst = hasPhonetic ? readUInt32() : 0;

    let charsRemaining = cch;
    let out = '';
    while (charsRemaining > 0 && segIdx < segments.length) {
      if (segPos >= segments[segIdx].length) {
        segIdx++;
        segPos = 0;
        if (segIdx >= segments.length) break;
        // CONTINUE record in SST starts with 1-byte high-byte flag
        const contFlag = segments[segIdx].readUInt8(segPos++);
        isUnicode = (contFlag & 0x01) !== 0;
      }
      const bytesPerChar = isUnicode ? 2 : 1;
      const availChars = Math.floor((segments[segIdx].length - segPos) / bytesPerChar);
      const takeChars = Math.min(charsRemaining, availChars);
      if (takeChars <= 0) break;
      const takeBytes = takeChars * bytesPerChar;
      out += segments[segIdx]
        .subarray(segPos, segPos + takeBytes)
        .toString(isUnicode ? 'utf16le' : 'latin1');
      segPos += takeBytes;
      charsRemaining -= takeChars;
    }

    if (cRun > 0) skipBytes(cRun * 4);
    if (cbExtRst > 0) skipBytes(cbExtRst);
    strings.push(out);
  }

  return { strings, nextIndex: idx };
}

function readShortBiffString(buf, offset, isUnicodeExplicit = null) {
  if (offset + 2 > buf.length) return '';
  const cch = buf.readUInt16LE(offset);
  let pos = offset + 2;
  let isUnicode = false;
  if (isUnicodeExplicit === null) {
    if (pos >= buf.length) return '';
    const flags = buf.readUInt8(pos++);
    isUnicode = (flags & 0x01) !== 0;
  } else {
    isUnicode = isUnicodeExplicit;
  }
  const byteLen = cch * (isUnicode ? 2 : 1);
  if (pos + byteLen > buf.length) {
    return buf.subarray(pos).toString(isUnicode ? 'utf16le' : 'latin1');
  }
  return buf.subarray(pos, pos + byteLen).toString(isUnicode ? 'utf16le' : 'latin1');
}

function parseOle2XlsMatrix(buffer) {
  const stream = readCfbStream(buffer);
  const records = parseBiffRecords(stream);
  if (records.length === 0) {
    throw new Error('The uploaded .xls file contains no readable records.');
  }

  const sheets = [];
  let sst = [];
  let globalBofSeen = false;
  let i = 0;

  // Parse Globals substream
  while (i < records.length) {
    const rec = records[i];
    if (rec.opcode === 0x0809) {
      if (globalBofSeen) break;
      globalBofSeen = true;
    } else if (rec.opcode === 0x0085 && rec.data.length >= 8) {
      const lbPlyPos = rec.data.readUInt32LE(0);
      const cch = rec.data.readUInt8(6);
      const flags = rec.data.readUInt8(7);
      const isUnicode = (flags & 0x01) !== 0;
      const byteLen = cch * (isUnicode ? 2 : 1);
      const name = rec.data.subarray(8, Math.min(rec.data.length, 8 + byteLen)).toString(isUnicode ? 'utf16le' : 'latin1');
      sheets.push({ name: name || `Sheet${sheets.length + 1}`, offset: lbPlyPos });
    } else if (rec.opcode === 0x00fc) {
      const parsed = parseSstRecords(records, i);
      sst = parsed.strings;
      i = parsed.nextIndex;
      continue;
    } else if (rec.opcode === 0x000a && globalBofSeen) {
      i++;
      break;
    }
    i++;
  }

  const firstSheet = sheets[0];
  let wsStartIdx = i;
  if (firstSheet) {
    const foundIdx = records.findIndex((r) => r.offset === firstSheet.offset);
    if (foundIdx !== -1) wsStartIdx = foundIdx;
  }

  const cellMap = new Map();
  let maxRow = -1;
  let maxCol = -1;
  let pendingFormulaCell = null;

  const setCell = (r, c, val) => {
    if (val === undefined || val === null) return;
    if (r > maxRow) maxRow = r;
    if (c > maxCol) maxCol = c;
    cellMap.set(`${r}:${c}`, val);
  };

  for (let idx = wsStartIdx; idx < records.length; idx++) {
    const rec = records[idx];
    if (rec.opcode === 0x000a) break; // EOF of first worksheet
    const d = rec.data;

    if (rec.opcode === 0x00fd && d.length >= 10) {
      // LABELSST
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      const sstIdx = d.readUInt32LE(6);
      setCell(r, c, sst[sstIdx] ?? '');
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x0204 && d.length >= 8) {
      // LABEL
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      setCell(r, c, readShortBiffString(d, 6));
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x0203 && d.length >= 14) {
      // NUMBER
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      setCell(r, c, d.readDoubleLE(6));
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x027e && d.length >= 10) {
      // RK
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      setCell(r, c, decodeRkNumber(d.readUInt32LE(6)));
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x00bd && d.length >= 10) {
      // MULRK
      const r = d.readUInt16LE(0);
      const colFirst = d.readUInt16LE(2);
      const count = Math.floor((d.length - 6) / 6);
      for (let k = 0; k < count; k++) {
        const rk = d.readUInt32LE(4 + k * 6 + 2);
        setCell(r, colFirst + k, decodeRkNumber(rk));
      }
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x0205 && d.length >= 8) {
      // BOOLERR
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      const val = d.readUInt8(6);
      const isErr = d.readUInt8(7);
      if (!isErr) setCell(r, c, val !== 0 ? 'TRUE' : 'FALSE');
      pendingFormulaCell = null;
    } else if (rec.opcode === 0x0006 && d.length >= 14) {
      // FORMULA
      const r = d.readUInt16LE(0);
      const c = d.readUInt16LE(2);
      const marker = d.readUInt16LE(12);
      if (marker === 0xffff) {
        const kind = d.readUInt8(6);
        if (kind === 0) {
          pendingFormulaCell = { r, c };
        } else if (kind === 1) {
          setCell(r, c, d.readUInt8(8) !== 0 ? 'TRUE' : 'FALSE');
          pendingFormulaCell = null;
        } else {
          pendingFormulaCell = null;
        }
      } else {
        setCell(r, c, d.readDoubleLE(6));
        pendingFormulaCell = null;
      }
    } else if (rec.opcode === 0x0207 && pendingFormulaCell) {
      // STRING result of preceding FORMULA
      setCell(pendingFormulaCell.r, pendingFormulaCell.c, readShortBiffString(d, 0));
      pendingFormulaCell = null;
    }
  }

  if (maxRow < 0 || maxCol < 0) {
    throw new Error('The first worksheet in this .xls file has no cell data.');
  }

  const rawMatrix = [];
  for (let r = 0; r <= maxRow; r++) {
    const row = [];
    for (let c = 0; c <= maxCol; c++) {
      const val = cellMap.get(`${r}:${c}`);
      row.push(val === undefined || val === null ? '' : val);
    }
    rawMatrix.push(row);
  }

  return {
    sheetName: firstSheet?.name || 'Sheet1',
    sheetNames: sheets.map((s) => s.name),
    rawMatrix
  };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .trim();
}

function tryParseMarkupSpreadsheet(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('<')) return null;

  // HTML <table> export saved as .xls
  if (/<table[\s>]/i.test(trimmed) || /<tr[\s>]/i.test(trimmed)) {
    const trMatches = trimmed.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const rawMatrix = [];
    for (const tr of trMatches) {
      const cellMatches = tr.match(/<(td|th)[^>]*>[\s\S]*?<\/\1>/gi) || [];
      if (cellMatches.length === 0) continue;
      rawMatrix.push(
        cellMatches.map((cell) =>
          decodeHtmlEntities(cell.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
        )
      );
    }
    if (rawMatrix.length > 0) {
      return { sheetName: 'Sheet1', sheetNames: ['Sheet1'], rawMatrix };
    }
  }

  // Excel 2003 XML SpreadsheetML (<Row><Cell><Data>...</Data></Cell></Row>)
  if (/<Worksheet/i.test(trimmed) && /<Row[\s>]/i.test(trimmed)) {
    const wsMatch = trimmed.match(/<Worksheet[^>]*ss:Name=["']([^"']+)["']/i);
    const firstTableMatch = trimmed.match(/<Table[\s\S]*?<\/Table>/i);
    const scope = firstTableMatch ? firstTableMatch[0] : trimmed;
    const rowMatches = scope.match(/<Row[\s\S]*?<\/Row>/gi) || [];
    const rawMatrix = [];
    for (const rowXml of rowMatches) {
      const cells = [];
      const cellMatches = rowXml.match(/<Cell[\s\S]*?(?:\/>|<\/Cell>)/gi) || [];
      let colCursor = 0;
      for (const cellXml of cellMatches) {
        const idxMatch = cellXml.match(/ss:Index=["'](\d+)["']/i);
        if (idxMatch) {
          const targetIdx = Math.max(0, Number(idxMatch[1]) - 1);
          while (colCursor < targetIdx) {
            cells.push('');
            colCursor++;
          }
        }
        const dataMatch = cellXml.match(/<Data[^>]*>([\s\S]*?)<\/Data>/i);
        cells.push(dataMatch ? decodeHtmlEntities(dataMatch[1].replace(/<[^>]+>/g, '')) : '');
        colCursor++;
      }
      rawMatrix.push(cells);
    }
    if (rawMatrix.length > 0) {
      const name = wsMatch?.[1] || 'Sheet1';
      return { sheetName: name, sheetNames: [name], rawMatrix };
    }
  }

  return null;
}

module.exports = {
  isOle2Binary,
  parseOle2XlsMatrix,
  tryParseMarkupSpreadsheet
};
