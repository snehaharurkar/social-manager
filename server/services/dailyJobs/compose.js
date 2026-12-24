/**
 * Builds the per-channel text for the daily jobs pack from validated jobs.
 * Lists and links come from the data, so links stay exact.
 */

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateLabel(runDate) {
  return new Date(`${runDate}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function jobLines(job) {
  return [
    [job.location, job.experience].filter(Boolean).join(' | '),
    job.qualification ? `Qualification: ${job.qualification}` : '',
    job.salary ? `Salary: ${job.salary}` : '',
    job.lastDate ? `Last date: ${job.lastDate}` : ''
  ].filter(Boolean);
}

function hashtagLine(hashtags = []) {
  const cleaned = [...new Set(['VirajetechJobs', ...hashtags]
    .map((h) => String(h || '').replace(/[^A-Za-z0-9_]/g, ''))
    .filter(Boolean))]
    .slice(0, 10);
  return cleaned.map((h) => `#${h}`).join(' ');
}

/** Splits text into chunks under limit, breaking on blank lines between jobs. */
function chunkText(text, limit) {
  const parts = text.split('\n\n');
  const chunks = [];
  let current = '';
  for (const part of parts) {
    const candidate = current ? `${current}\n\n${part}` : part;
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = part.length > limit ? `${part.slice(0, limit - 3)}...` : part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function composePack({ jobs, headline, intro, hashtags = [], brand, runDate }) {
  const dateLabel = formatDateLabel(runDate);
  const tags = hashtagLine(hashtags);
  const contact = `${brand.website} | WhatsApp ${brand.whatsapp} | ${brand.email}`;
  const cleanHeadline = String(headline || `${jobs.length} new job openings today`).trim();
  const cleanIntro = String(intro || '').trim();

  const numbered = jobs.map((job, i) => {
    const lines = [`${i + 1}. ${job.title} - ${job.company}`, ...jobLines(job), `Apply: ${job.applyUrl}`];
    return lines.join('\n');
  });

  // Telegram: photo caption (short), then the full list as text, then the PDF.
  const telegramCaption = [
    `${brand.name} ${brand.tagline} | ${dateLabel}`,
    cleanHeadline,
    cleanIntro,
    'Full list with apply links below. Brochure PDF attached.'
  ].filter(Boolean).join('\n\n').slice(0, 1000);
  const telegramListMessages = chunkText(
    [`${jobs.length} openings for ${dateLabel}`, ...numbered, brand.disclaimer, contact, tags].join('\n\n'),
    3900
  );

  // Telegram direct messages to leads: the greeting is added per person when sending.
  const telegramLeadMessages = chunkText(
    [cleanHeadline, cleanIntro, ...numbered, brand.disclaimer, contact, 'Send /stopjobs to stop these job updates.'].filter(Boolean).join('\n\n'),
    3700
  );

  // WhatsApp: one text of up to 4,096 characters per part.
  const whatsappMessages = chunkText(
    [`*${cleanHeadline}*`, cleanIntro, ...numbered, brand.disclaimer, brand.website, 'Reply STOP to stop these job updates.'].filter(Boolean).join('\n\n'),
    3900
  );

  // Instagram: captions hold 2,200 characters. Links go in when they all fit, otherwise only the list does.
  const instagramText = (list, applyLine) => [
    `${cleanHeadline} (${dateLabel})`,
    cleanIntro,
    list,
    applyLine,
    brand.disclaimer,
    tags
  ].filter(Boolean).join('\n\n');
  const jobTitleLine = (j, i) => `${i + 1}. ${j.title} - ${j.company}${j.location ? ` (${j.location})` : ''}`;
  let instagramCaption = instagramText(jobs.map((j, i) => `${jobTitleLine(j, i)}\nApply: ${j.applyUrl}`).join('\n\n'), '');
  if (instagramCaption.length > 2150) {
    instagramCaption = instagramText(jobs.map(jobTitleLine).join('\n'), `For the apply links, message us on WhatsApp ${brand.whatsapp}.`).slice(0, 2150);
  }

  // Email (HTML + text). The app adds the unsubscribe footer itself.
  const emailSubject = `${brand.name} Jobs: ${jobs.length} new openings (${dateLabel})`;
  const emailHtml = `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 0;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td style="background:${esc(brand.navy)};padding:24px 28px;">
<div style="color:${esc(brand.gold)};font-weight:bold;font-size:13px;letter-spacing:1px;">${esc(brand.name.toUpperCase())}</div>
<div style="color:#ffffff;font-size:24px;font-weight:bold;margin-top:4px;">${esc(brand.tagline)}</div>
<div style="color:#c9d6ea;font-size:13px;margin-top:4px;">${esc(dateLabel)} &middot; ${jobs.length} openings</div>
</td></tr>
<tr><td style="padding:20px 28px 4px 28px;font-size:15px;line-height:1.5;">
<p style="margin:0 0 6px 0;">Hello,</p>
<p style="margin:0 0 6px 0;"><strong>${esc(cleanHeadline)}</strong></p>
${cleanIntro ? `<p style="margin:0 0 6px 0;">${esc(cleanIntro)}</p>` : ''}
</td></tr>
${jobs.map((job) => `<tr><td style="padding:10px 28px;">
<div style="border:1px solid #e2e8f0;border-left:4px solid ${esc(brand.gold)};border-radius:8px;padding:12px 14px;">
<div style="font-size:16px;font-weight:bold;color:${esc(brand.navy)};">${esc(job.title)}</div>
<div style="font-size:14px;color:#334155;margin-top:2px;">${esc(job.company)}</div>
<div style="font-size:13px;color:#64748b;margin-top:4px;">${jobLines(job).map(esc).join('<br>')}</div>
<div style="margin-top:8px;"><a href="${esc(job.applyUrl)}" style="display:inline-block;background:${esc(brand.navy)};color:#ffffff;text-decoration:none;font-size:13px;padding:7px 14px;border-radius:6px;">Apply on official site</a></div>
</div></td></tr>`).join('\n')}
<tr><td style="padding:16px 28px 24px 28px;font-size:12px;color:#64748b;line-height:1.5;">
${esc(brand.disclaimer)}<br><br>
<strong style="color:${esc(brand.navy)};">${esc(brand.website)}</strong> &middot; WhatsApp ${esc(brand.whatsapp)} &middot; ${esc(brand.email)}
</td></tr>
</table></td></tr></table></body></html>`;
  const emailText = [
    `Hello,`,
    cleanHeadline,
    cleanIntro,
    numbered.join('\n\n'),
    brand.disclaimer,
    contact
  ].filter(Boolean).join('\n\n');

  return {
    headline: cleanHeadline,
    intro: cleanIntro,
    hashtags: tags,
    telegramCaption,
    telegramListMessages,
    telegramLeadMessages,
    whatsappMessages,
    instagramCaption,
    emailSubject,
    emailHtml,
    emailText
  };
}

const unique = (values) => [...new Set(values.map((v) => String(v || '').trim()).filter(Boolean))];

function shortList(values, max) {
  if (values.length > max) return `${values.slice(0, max).join(', ')} and ${values.length - max} more`;
  return values.length > 1 ? `${values.slice(0, -1).join(', ')} and ${values.at(-1)}` : values[0] || '';
}

/** Writes each batch's own headline, intro and hashtags from the jobs in it. No AI service is used. */
function writeCopy(jobs) {
  const companies = unique(jobs.map((j) => j.company));
  const cities = unique(jobs.map((j) => String(j.location || '').split(/[,/(|]/)[0]));
  const freshers = jobs.filter((j) => /fresher|^\s*0(?!\d)/i.test(j.experience || '')).length;
  const headline = jobs.length === 1
    ? `New opening: ${jobs[0].title} at ${jobs[0].company}`
    : `${jobs.length} new openings at ${shortList(companies, 3)}`;
  const intro = [
    cities.length ? `Locations: ${shortList(cities, 4)}.` : '',
    freshers ? `${freshers === jobs.length ? 'Open' : `${freshers} of them ${freshers === 1 ? 'is' : 'are'} open`} to freshers.` : '',
    'Apply directly on the official links.'
  ].filter(Boolean).join(' ');
  const word = (s) => s.replace(/[^A-Za-z0-9]/g, '');
  const hashtags = [
    'JobUpdates',
    ...(freshers ? ['FreshersJobs'] : []),
    ...unique(jobs.map((j) => word(String(j.category || '')))).slice(0, 3).map((c) => (/jobs$/i.test(c) ? c : `${c}Jobs`)),
    ...cities.map(word).filter(Boolean).slice(0, 3).map((c) => (/^remote$/i.test(c) ? 'RemoteJobs' : `JobsIn${c}`))
  ];
  return { headline, intro, hashtags };
}

module.exports = { composePack, writeCopy, chunkText };
