// Mocked/static test (no DB, no network): every scheduled_posts column the scheduler
// writes must be created by some migration. Regression guard for the missing
// updated_at column that silently stopped all scheduled publishing.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'server', 'db', 'migrations');

function scheduledPostsColumnsFromMigrations() {
  const cols = new Set();
  for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql'))) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    const create = sql.match(/CREATE TABLE IF NOT EXISTS scheduled_posts\s*\(([\s\S]*?)\n\);/i);
    if (create) {
      for (const line of create[1].split('\n')) {
        const m = line.trim().match(/^([a-z_]+)\s+[A-Z]/);
        if (m) cols.add(m[1]);
      }
    }
    const alterRe = /ALTER TABLE scheduled_posts([\s\S]*?);/gi;
    let a;
    while ((a = alterRe.exec(sql))) {
      for (const m of a[1].matchAll(/ADD COLUMN (?:IF NOT EXISTS )?([a-z_]+)/gi)) cols.add(m[1]);
    }
  }
  return cols;
}

function scheduledPostsColumnsWrittenBy(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const cols = new Set();
  const re = /UPDATE scheduled_posts\s+SET([\s\S]*?)WHERE/g;
  let m;
  while ((m = re.exec(src))) {
    for (const c of m[1].matchAll(/([a-z_]+)\s*=/g)) cols.add(c[1]);
  }
  return cols;
}

describe('scheduled_posts schema vs code', () => {
  it('has a migration for every column scheduler.js and posts.js update', () => {
    const existing = scheduledPostsColumnsFromMigrations();
    for (const file of ['server/services/scheduler.js', 'server/routes/posts.js']) {
      const missing = [...scheduledPostsColumnsWrittenBy(file)].filter((c) => !existing.has(c));
      expect({ file, missing }).toEqual({ file, missing: [] });
    }
  });
});
