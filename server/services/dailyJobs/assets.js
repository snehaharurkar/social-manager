/**
 * Daily jobs pack: renders the branded template image, GIF, short vertical video and PDF brochure.
 *
 * Everything is drawn locally (no paid design API): @napi-rs/canvas for images and frames,
 * gifenc for the GIF, pdfkit for the brochure and ffmpeg-static for the MP4.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

let fontsRegistered = false;

const DEFAULT_BRAND = {
  name: 'Virajetech',
  tagline: 'Daily Job Updates',
  website: 'virajetech.com',
  email: 'info@virajetech.com',
  whatsapp: '+91 8618501719',
  navy: '#0B1F3A',
  navyLight: '#16335C',
  gold: '#F2B705',
  disclaimer:
    'Job details are collected from public sources. Always apply on the official link. Virajetech does not charge for jobs and does not promise placement.'
};

function mergeBrand(brand = {}) {
  const out = { ...DEFAULT_BRAND };
  for (const [k, v] of Object.entries(brand || {})) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

function fontPath(family, weight, ext = 'woff2') {
  return require.resolve(`@fontsource/${family}/files/${family}-latin-${weight}-normal.${ext}`);
}

function canvasLib() {
  const lib = require('@napi-rs/canvas');
  if (!fontsRegistered) {
    lib.GlobalFonts.registerFromPath(fontPath('poppins', 700), 'VjPoppinsBold');
    lib.GlobalFonts.registerFromPath(fontPath('poppins', 600), 'VjPoppinsSemi');
    lib.GlobalFonts.registerFromPath(fontPath('inter', 400), 'VjInter');
    lib.GlobalFonts.registerFromPath(fontPath('inter', 600), 'VjInterSemi');
    fontsRegistered = true;
  }
  return lib;
}

const F = {
  title: (px) => `${px}px VjPoppinsBold`,
  semi: (px) => `${px}px VjPoppinsSemi`,
  body: (px) => `${px}px VjInter`,
  bodySemi: (px) => `${px}px VjInterSemi`
};

function formatDisplayDate(dateStr) {
  const d = dateStr ? new Date(`${dateStr}T00:00:00Z`) : new Date();
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Break text into lines that fit maxWidth; cuts with an ellipsis after maxLines. */
function wrapText(ctx, text, maxWidth, maxLines = 2) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1);
    kept[maxLines - 1] = `${last.trimEnd()}…`;
    return kept;
  }
  return lines;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function jobMetaLine(job) {
  return [job.location, job.experience].filter(Boolean).join('  •  ');
}

function drawBackground(ctx, w, h, brand) {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, brand.navy);
  g.addColorStop(1, brand.navyLight);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // Soft gold accent circles
  ctx.globalAlpha = 0.06;
  ctx.fillStyle = brand.gold;
  ctx.beginPath();
  ctx.arc(w * 0.92, h * 0.08, w * 0.28, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(w * 0.05, h * 0.95, w * 0.22, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawHeader(ctx, w, brand, dateLabel, scale = 1) {
  const pad = 60 * scale;
  ctx.fillStyle = brand.gold;
  ctx.font = F.title(30 * scale);
  ctx.fillText(brand.name.toUpperCase(), pad, 95 * scale);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = F.title(64 * scale);
  ctx.fillText(brand.tagline, pad, 175 * scale);
  ctx.fillStyle = '#C9D6EA';
  ctx.font = F.body(30 * scale);
  ctx.fillText(dateLabel, pad, 225 * scale);
  ctx.fillStyle = brand.gold;
  ctx.fillRect(pad, 250 * scale, 120 * scale, 6 * scale);
}

function drawFooter(ctx, w, h, brand, scale = 1) {
  const pad = 60 * scale;
  ctx.fillStyle = brand.gold;
  ctx.fillRect(0, h - 120 * scale, w, 120 * scale);
  ctx.fillStyle = brand.navy;
  ctx.font = F.title(30 * scale);
  ctx.fillText(brand.website, pad, h - 70 * scale);
  ctx.font = F.bodySemi(24 * scale);
  ctx.fillText(`WhatsApp ${brand.whatsapp}  •  ${brand.email}`, pad, h - 32 * scale);
}

/** Template image: 1080x1350 portrait card with up to 6 jobs. Returns a PNG buffer. */
function renderTemplateImage({ jobs, brand: brandIn, runDate }) {
  const { createCanvas } = canvasLib();
  const brand = mergeBrand(brandIn);
  const W = 1080;
  const H = 1350;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  drawBackground(ctx, W, H, brand);
  drawHeader(ctx, W, brand, formatDisplayDate(runDate));

  const shown = jobs.slice(0, 6);
  const top = 285;
  const bottom = H - 175;
  const gap = 16;
  const cardH = Math.min(150, (bottom - top - gap * (shown.length - 1)) / Math.max(shown.length, 1));
  const inner = (cardH - 135) / 2; // vertical centring when there are fewer cards
  shown.forEach((job, i) => {
    const y = top + i * (cardH + gap);
    ctx.fillStyle = 'rgba(255,255,255,0.96)';
    roundRect(ctx, 60, y, W - 120, cardH, 22);
    ctx.fill();
    ctx.fillStyle = brand.gold;
    roundRect(ctx, 60, y, 14, cardH, 7);
    ctx.fill();
    ctx.fillStyle = brand.navy;
    ctx.font = F.semi(32);
    ctx.fillText(wrapText(ctx, job.title, W - 220, 1)[0] || '', 100, y + inner + 46);
    ctx.fillStyle = '#334155';
    ctx.font = F.bodySemi(26);
    ctx.fillText(wrapText(ctx, job.company, W - 220, 1)[0] || '', 100, y + inner + 84);
    ctx.fillStyle = '#64748B';
    ctx.font = F.body(23);
    const meta = jobMetaLine(job);
    if (meta) ctx.fillText(wrapText(ctx, meta, W - 220, 1)[0], 100, y + inner + 117);
  });

  ctx.fillStyle = '#E2E8F0';
  ctx.font = F.bodySemi(26);
  const extra = jobs.length - shown.length;
  const more = extra > 0 ? `+${extra} more ${extra === 1 ? 'job' : 'jobs'} in the brochure. ` : '';
  ctx.fillText(`${more}Apply links in the caption.`, 60, H - 138);
  drawFooter(ctx, W, H, brand);
  return canvas.toBuffer('image/png');
}

/** Draws one frame of a slide (intro, job, outro) at a given progress 0..1 for animation. */
function drawSlide(ctx, W, H, slide, brand, progress, scale) {
  drawBackground(ctx, W, H, brand);
  const ease = 1 - Math.pow(1 - Math.min(1, progress * 3), 3); // quick ease-out at start
  const offset = (1 - ease) * 80 * scale;
  ctx.globalAlpha = ease;
  const pad = 70 * scale;
  if (slide.kind === 'intro') {
    ctx.fillStyle = brand.gold;
    ctx.font = F.title(54 * scale);
    ctx.fillText(brand.name.toUpperCase(), pad, H * 0.33 + offset);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = F.title(96 * scale);
    wrapText(ctx, brand.tagline, W - pad * 2, 2).forEach((l, i) => ctx.fillText(l, pad, H * 0.33 + (120 + i * 110) * scale + offset));
    ctx.fillStyle = '#C9D6EA';
    ctx.font = F.body(44 * scale);
    ctx.fillText(slide.dateLabel, pad, H * 0.33 + 360 * scale + offset);
    ctx.fillStyle = brand.gold;
    ctx.font = F.semi(48 * scale);
    ctx.fillText(`${slide.count} new openings today`, pad, H * 0.33 + 450 * scale + offset);
  } else if (slide.kind === 'job') {
    const job = slide.job;
    ctx.fillStyle = brand.gold;
    ctx.font = F.semi(40 * scale);
    ctx.fillText(`JOB ${slide.index} OF ${slide.count}`, pad, 260 * scale);
    const textW = W - pad * 2 - 100 * scale;
    ctx.font = F.title(70 * scale);
    const titleLines = wrapText(ctx, job.title, textW, 3);
    ctx.font = F.semi(50 * scale);
    const companyLines = wrapText(ctx, job.company, textW, 2);
    ctx.font = F.body(42 * scale);
    const rows = [
      job.location && `Location: ${job.location}`,
      job.experience && `Experience: ${job.experience}`,
      job.qualification && `Qualification: ${job.qualification}`,
      job.salary && `Salary: ${job.salary}`,
      job.lastDate && `Apply by: ${job.lastDate}`
    ].filter(Boolean).flatMap((row) => wrapText(ctx, row, textW, 2));
    const contentH = titleLines.length * 86 + 20 + companyLines.length * 64 + 30 + rows.length * 60;
    const cardH = Math.min(H - 330 * scale - 420 * scale, (contentH + 140) * scale);
    const cardY = 330 * scale + offset;
    ctx.fillStyle = 'rgba(255,255,255,0.97)';
    roundRect(ctx, pad, cardY, W - pad * 2, cardH, 36 * scale);
    ctx.fill();
    ctx.fillStyle = brand.gold;
    ctx.fillRect(pad, cardY + 40 * scale, 12 * scale, 140 * scale);
    let y = cardY + 120 * scale;
    ctx.fillStyle = brand.navy;
    ctx.font = F.title(70 * scale);
    for (const line of titleLines) {
      ctx.fillText(line, pad + 50 * scale, y);
      y += 86 * scale;
    }
    y += 20 * scale;
    ctx.fillStyle = '#334155';
    ctx.font = F.semi(50 * scale);
    for (const line of companyLines) {
      ctx.fillText(line, pad + 50 * scale, y);
      y += 64 * scale;
    }
    y += 30 * scale;
    ctx.font = F.body(42 * scale);
    ctx.fillStyle = '#475569';
    for (const line of rows) {
      if (y > cardY + cardH - 30 * scale) break;
      ctx.fillText(line, pad + 50 * scale, y);
      y += 60 * scale;
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.font = F.semi(40 * scale);
    ctx.fillText('Apply link in the description', pad, H - 300 * scale);
  } else {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = F.title(80 * scale);
    wrapText(ctx, 'Get daily job updates', W - pad * 2, 2).forEach((l, i) => ctx.fillText(l, pad, H * 0.35 + i * 96 * scale + offset));
    ctx.fillStyle = brand.gold;
    ctx.font = F.semi(52 * scale);
    ctx.fillText(brand.website, pad, H * 0.35 + 260 * scale + offset);
    ctx.fillStyle = '#C9D6EA';
    ctx.font = F.body(42 * scale);
    ctx.fillText(`WhatsApp ${brand.whatsapp}`, pad, H * 0.35 + 340 * scale + offset);
    ctx.fillText(brand.email, pad, H * 0.35 + 400 * scale + offset);
    ctx.font = F.body(30 * scale);
    wrapText(ctx, brand.disclaimer, W - pad * 2, 4).forEach((l, i) => ctx.fillText(l, pad, H * 0.35 + (520 + i * 42) * scale + offset));
  }
  ctx.globalAlpha = 1;
  drawFooter(ctx, W, H, brand, scale);
}

function buildSlides(jobs, runDate) {
  const dateLabel = formatDisplayDate(runDate);
  return [
    { kind: 'intro', dateLabel, count: jobs.length, seconds: 3 },
    ...jobs.map((job, i) => ({ kind: 'job', job, index: i + 1, count: jobs.length, seconds: 3.5 })),
    { kind: 'outro', seconds: 4 }
  ];
}

/** Animated GIF (square) cycling through the jobs. Returns a Buffer. */
function renderGif({ jobs, brand: brandIn, runDate, size = 600 }) {
  const { createCanvas } = canvasLib();
  const { GIFEncoder, quantize, applyPalette } = require('gifenc');
  const brand = mergeBrand(brandIn);
  const W = size;
  const H = size;
  const scale = size / 1080;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const gif = GIFEncoder();
  const slides = buildSlides(jobs.slice(0, 8), runDate);
  for (const slide of slides) {
    // Two frames per slide: a short entrance frame and the settled frame
    for (const [progress, delay] of [[0.12, 120], [1, slide.kind === 'job' ? 2000 : 1800]]) {
      ctx.clearRect(0, 0, W, H);
      drawSlide(ctx, W, H, slide, brand, progress, scale * 1.25);
      const { data } = ctx.getImageData(0, 0, W, H);
      const palette = quantize(data, 128);
      const index = applyPalette(data, palette);
      gif.writeFrame(index, W, H, { palette, delay });
    }
  }
  gif.finish();
  return Buffer.from(gif.bytes());
}

function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  try {
    const p = require('ffmpeg-static');
    if (p && fs.existsSync(p)) return p;
  } catch {}
  return 'ffmpeg';
}

/** Vertical 1080x1920 MP4 (YouTube Shorts friendly, under 60 s). Writes to outPath. */
async function renderVideo({ jobs, brand: brandIn, runDate, outPath, fps = 24 }) {
  const { createCanvas } = canvasLib();
  const brand = mergeBrand(brandIn);
  const W = 1080;
  const H = 1920;
  const slides = buildSlides(jobs.slice(0, 12), runDate);
  const total = slides.reduce((s, x) => s + x.seconds, 0);
  if (total > 58) {
    const factor = 58 / total;
    slides.forEach((s) => { s.seconds = s.seconds * factor; });
  }
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  const ffmpeg = spawn(resolveFfmpegPath(), [
    '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', 'pipe:0',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
    '-shortest',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '23',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
    outPath
  ], { stdio: ['pipe', 'ignore', 'pipe'] });

  let stderr = '';
  let stdinError = null;
  ffmpeg.stdin.on('error', (err) => { stdinError = err; });
  ffmpeg.stderr.on('data', (d) => { stderr += d.toString(); });
  const done = new Promise((resolve, reject) => {
    ffmpeg.on('error', (err) => reject(new Error(`ffmpeg could not start: ${err.message}`)));
    ffmpeg.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-400)}`))));
  });

  const write = (buf) => new Promise((resolve, reject) => {
    if (ffmpeg.stdin.write(buf)) return resolve();
    ffmpeg.stdin.once('drain', resolve);
  });

  try {
    for (const slide of slides) {
      const frames = Math.max(1, Math.round(slide.seconds * fps));
      let settled = null;
      for (let f = 0; f < frames; f++) {
        const progress = f / frames;
        // After the entrance animation the slide is static: reuse the settled frame
        if (progress > 0.34 && settled) {
          await write(settled);
          continue;
        }
        drawSlide(ctx, W, H, slide, brand, progress, 1);
        const buf = Buffer.from(ctx.getImageData(0, 0, W, H).data.buffer);
        if (progress > 0.34) settled = buf;
        await write(buf);
        if (stdinError) throw new Error(`ffmpeg stopped reading frames: ${stderr.slice(-400) || stdinError.message}`);
      }
    }
  } finally {
    ffmpeg.stdin.end();
  }
  await done;
  return outPath;
}

/** A4 PDF brochure listing every job with clickable apply links. Writes to outPath. */
/** The embedded web fonts carry the Latin set only, so swap the few symbols job posts often use. */
function pdfSafe(text) {
  return String(text || '')
    .replace(/₹\s?/g, 'Rs. ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2022\u2026]/g, '');
}

async function renderBrochure({ jobs: jobsIn, brand: brandIn, runDate, headline: headlineIn, outPath }) {
  const jobs = jobsIn.map((j) => Object.fromEntries(Object.entries(j).map(([k, v]) => [k, typeof v === 'string' && k !== 'applyUrl' ? pdfSafe(v) : v])));
  const headline = headlineIn ? pdfSafe(headlineIn) : '';
  const PDFDocument = require('pdfkit');
  const brand = mergeBrand(brandIn);
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `${brand.name} ${brand.tagline} ${runDate}` } });
  const stream = fs.createWriteStream(outPath);
  doc.pipe(stream);
  doc.registerFont('bold', fontPath('poppins', 700, 'woff'));
  doc.registerFont('semi', fontPath('poppins', 600, 'woff'));
  doc.registerFont('body', fontPath('inter', 400, 'woff'));
  doc.registerFont('bodySemi', fontPath('inter', 600, 'woff'));

  const pageW = doc.page.width;
  const contentW = pageW - 80;

  const drawPageFooter = () => {
    const y = doc.page.height - 50;
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing inside the bottom margin must not start a new page
    doc.save();
    doc.rect(0, y - 10, pageW, 60).fill(brand.gold);
    doc.fillColor(brand.navy).font('semi').fontSize(10)
      .text(`${brand.website}  •  WhatsApp ${brand.whatsapp}  •  ${brand.email}`, 40, y + 4, { width: contentW, align: 'center', lineBreak: false });
    doc.restore();
    doc.page.margins.bottom = savedBottom;
  };

  // Cover band
  doc.rect(0, 0, pageW, 150).fill(brand.navy);
  doc.fillColor(brand.gold).font('bold').fontSize(14).text(brand.name.toUpperCase(), 40, 36);
  doc.fillColor('#FFFFFF').font('bold').fontSize(28).text(brand.tagline, 40, 56);
  doc.fillColor('#C9D6EA').font('body').fontSize(12).text(`${formatDisplayDate(runDate)}  •  ${jobs.length} openings`, 40, 100);
  doc.y = 170;
  if (headline) {
    doc.fillColor('#334155').font('body').fontSize(11).text(headline, 40, doc.y, { width: contentW });
    doc.moveDown(0.8);
  }

  jobs.forEach((job, i) => {
    const needed = 120;
    if (doc.y + needed > doc.page.height - 80) {
      drawPageFooter();
      doc.addPage();
      doc.y = 50;
    }
    const startY = doc.y;
    doc.fillColor(brand.gold).rect(40, startY, 4, 16).fill();
    doc.fillColor(brand.navy).font('semi').fontSize(14).text(`${i + 1}. ${job.title}`, 52, startY, { width: contentW - 12 });
    doc.fillColor('#334155').font('bodySemi').fontSize(11).text(job.company || '', 52, doc.y + 2, { width: contentW - 12 });
    const details = [
      job.location && `Location: ${job.location}`,
      job.experience && `Experience: ${job.experience}`,
      job.qualification && `Qualification: ${job.qualification}`,
      job.salary && `Salary: ${job.salary}`,
      job.jobType && `Type: ${job.jobType}`,
      job.lastDate && `Last date: ${job.lastDate}`
    ].filter(Boolean).join('   |   ');
    if (details) doc.fillColor('#475569').font('body').fontSize(9.5).text(details, 52, doc.y + 3, { width: contentW - 12 });
    if (job.applyUrl) {
      doc.fillColor('#1D4ED8').font('bodySemi').fontSize(9.5)
        .text(`Apply: ${job.applyUrl}`, 52, doc.y + 3, { width: contentW - 12, link: job.applyUrl, underline: true });
    }
    doc.moveDown(0.4);
    doc.strokeColor('#E2E8F0').lineWidth(1).moveTo(40, doc.y + 4).lineTo(pageW - 40, doc.y + 4).stroke();
    doc.y += 12;
  });

  if (doc.y + 70 > doc.page.height - 80) {
    drawPageFooter();
    doc.addPage();
    doc.y = 50;
  }
  doc.moveDown(0.5);
  doc.fillColor('#64748B').font('body').fontSize(8.5).text(brand.disclaimer, 40, doc.y, { width: contentW });
  drawPageFooter();
  doc.end();
  await new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
  return outPath;
}

/**
 * Renders the whole pack into workDir. Each asset is attempted independently so one
 * failure (for example ffmpeg missing) does not lose the others.
 */
async function renderJobsPack({ jobs, brand, runDate, headline, workDir }) {
  fs.mkdirSync(workDir, { recursive: true });
  const stamp = String(runDate || new Date().toISOString().slice(0, 10));
  const results = {};
  const errors = {};

  const attempt = async (key, fn) => {
    try {
      results[key] = await fn();
    } catch (err) {
      errors[key] = err.message || String(err);
    }
  };

  await attempt('image', async () => {
    const p = path.join(workDir, `virajetech_jobs_${stamp}.png`);
    fs.writeFileSync(p, renderTemplateImage({ jobs, brand, runDate }));
    return p;
  });
  await attempt('gif', async () => {
    const p = path.join(workDir, `virajetech_jobs_${stamp}.gif`);
    fs.writeFileSync(p, renderGif({ jobs, brand, runDate }));
    return p;
  });
  await attempt('brochure', async () => renderBrochure({ jobs, brand, runDate, headline, outPath: path.join(workDir, `virajetech_jobs_${stamp}.pdf`) }));
  await attempt('video', async () => renderVideo({ jobs, brand, runDate, outPath: path.join(workDir, `virajetech_jobs_${stamp}.mp4`) }));

  return { files: results, errors };
}

module.exports = {
  DEFAULT_BRAND,
  mergeBrand,
  renderTemplateImage,
  renderGif,
  renderVideo,
  renderBrochure,
  renderJobsPack,
  wrapText
};
