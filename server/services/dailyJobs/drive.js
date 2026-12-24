/**
 * Job files from a folder on this computer's own drive (not Google Drive). A scheduled task outside
 * the app saves a file every few hours, named YYYY-MM-DD-HHmm.json (or YYYY-MM-DD.json), in
 * <app folder>/daily-jobs. The app only reads it. Set DAILY_JOBS_FOLDER in .env to use another folder.
 *
 * File format: { "date": "YYYY-MM-DD", "jobs": [ { title, company, location, experience,
 * qualification, salary, jobType, postedDate, lastDate, applyUrl, sourceUrl, category } ] }
 */
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_FILE_BYTES = 1024 * 1024;
const FILE_NAME = /^(\d{4}-\d{2}-\d{2})(-([01]\d|2[0-3])[0-5]\d)?\.json$/;
const STILL_WRITING_MS = 15 * 1000;
const MAX_AGE_MS = 24 * 3600 * 1000;

function jobsFolder() {
  const custom = String(process.env.DAILY_JOBS_FOLDER || '').trim();
  return custom ? path.resolve(custom) : path.resolve(__dirname, '..', '..', '..', 'daily-jobs');
}

/** Job files saved in the last 24 hours, oldest first. A file touched seconds ago may still be copying, so it waits. */
async function listJobFiles({ folder = jobsFolder(), now = Date.now() } = {}) {
  let names;
  try {
    names = await fs.readdir(folder);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = [];
  for (const name of names.filter((n) => FILE_NAME.test(n)).sort()) {
    const info = await fs.stat(path.join(folder, name)).catch(() => null);
    if (!info?.isFile()) continue;
    const age = now - info.mtimeMs;
    if (age >= STILL_WRITING_MS && age <= MAX_AGE_MS) files.push(name);
  }
  return files;
}

/** Reads one job file and returns its jobs. Throws a plain explanation when the file is unusable. */
async function readJobFile(name, { folder = jobsFolder() } = {}) {
  const match = String(name).match(FILE_NAME);
  if (!match) throw new Error('Invalid job file name.');
  const full = path.join(folder, name);
  const info = await fs.stat(full).catch(() => null);
  if (!info?.isFile()) throw new Error(`The file ${name} is no longer in the folder.`);
  if (info.size > MAX_FILE_BYTES) throw new Error(`The file ${name} is too large (over 1 MB).`);
  let data;
  try {
    data = JSON.parse((await fs.readFile(full, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`The file ${name} is not valid JSON.`);
  }
  const jobs = Array.isArray(data) ? data : data?.jobs;
  if (!Array.isArray(jobs)) throw new Error(`The file ${name} has no "jobs" list.`);
  if (data.date && data.date !== match[1]) throw new Error(`The file ${name} is for ${String(data.date).slice(0, 20)}, not ${match[1]}.`);
  return jobs.filter((j) => j && typeof j === 'object');
}

module.exports = { jobsFolder, listJobFiles, readJobFile };
