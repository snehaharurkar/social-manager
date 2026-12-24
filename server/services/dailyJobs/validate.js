/** Checks the jobs read from a file before anything is posted. */
const crypto = require('node:crypto');

function normalizeDate(value) {
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

/** Keeps only complete jobs that are still open and recent. Returns { jobs, dropped: [{ title, reason }] }. */
function validateJobs(rawJobs = [], { todayIst, maxAgeDays = 7, maxJobs = 8 }) {
  const today = new Date(`${todayIst}T00:00:00Z`);
  const jobs = [];
  const dropped = [];
  const seen = new Set();
  for (const raw of rawJobs) {
    const job = {
      title: String(raw.title || '').trim().slice(0, 160),
      company: String(raw.company || '').trim().slice(0, 120),
      location: String(raw.location || '').trim().slice(0, 120),
      experience: String(raw.experience || '').trim().slice(0, 80),
      qualification: String(raw.qualification || '').trim().slice(0, 120),
      salary: String(raw.salary || '').trim().slice(0, 80),
      jobType: String(raw.jobType || '').trim().slice(0, 40),
      postedDate: normalizeDate(raw.postedDate),
      lastDate: normalizeDate(raw.lastDate),
      applyUrl: String(raw.applyUrl || '').trim(),
      sourceUrl: String(raw.sourceUrl || '').trim(),
      category: String(raw.category || '').trim().slice(0, 40)
    };
    const label = `${job.title || '?'} at ${job.company || '?'}`;
    if (!job.title || !job.company) { dropped.push({ title: label, reason: 'missing title or company' }); continue; }
    if (!/^https:\/\//i.test(job.applyUrl)) { dropped.push({ title: label, reason: 'no https apply link' }); continue; }
    if (job.lastDate && new Date(`${job.lastDate}T00:00:00Z`) < today) { dropped.push({ title: label, reason: 'last date has passed' }); continue; }
    if (job.postedDate) {
      const ageDays = (today - new Date(`${job.postedDate}T00:00:00Z`)) / 86400000;
      if (ageDays > maxAgeDays) { dropped.push({ title: label, reason: `posted ${Math.round(ageDays)} days ago` }); continue; }
    }
    const key = jobKey(job);
    if (seen.has(key)) { dropped.push({ title: label, reason: 'duplicate in today\'s list' }); continue; }
    seen.add(key);
    jobs.push(job);
    if (jobs.length >= maxJobs) break;
  }
  return { jobs, dropped };
}

/** Stable key used to avoid posting the same opening twice across days. */
function jobKey(job) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Same company, role and city counts as the same opening even if a job board gives it a new link.
  const basis = `${norm(job.company)}|${norm(job.title)}|${norm(job.location)}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

module.exports = { validateJobs, jobKey };
