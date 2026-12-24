const request = require('supertest');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { writeObjectsToXlsxBuffer, readSpreadsheetMatrix } = require('../server/services/spreadsheet');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Write routes whose id column is bigint. A malformed id used to come back as a 500 with the raw
// Postgres error, and POST /telegram/destinations/:id/test never answered at all.
const ROUTES = [
  ['put', '/api/rules/:id'],
  ['delete', '/api/posts/:id'],
  ['post', '/api/posts/:id/publish-now'],
  ['delete', '/api/instagram/leads/:id'],
  ['put', '/api/telegram/destinations/:id'],
  ['post', '/api/telegram/destinations/:id/test'],
  ['delete', '/api/telegram/drafts/:id'],
  ['delete', '/api/calling/campaigns/:id'],
  ['post', '/api/calling/follow-ups/:id/complete'],
  ['put', '/api/brand/knowledge/:id'],
  ['post', '/api/automations/notifications/logs/:id/retry'],
  ['patch', '/api/notifications/:id/read'],
  ['patch', '/api/email/messages/:id'],
  ['delete', '/api/email/campaigns/:id'],
  ['post', '/api/daily-jobs/runs/:id/retry']
];

describe('API error handling', () => {
  let app;
  let token;

  beforeAll(async () => {
    await resetTestDatabase();
    ({ app, token } = await createAppAndAdminSession());
  });

  it.each(ROUTES)('%s %s answers 400 for a non-numeric id', async (method, route) => {
    const res = await request(app)[method](route.replace(':id', 'abc'))
      .set('Authorization', `Bearer ${token}`)
      .timeout(5000)
      .send({});
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/invalid input syntax|bigint/i);
  });

  it('answers 500 instead of hanging when an async route rejects', async () => {
    require('../server/middleware/asyncErrors');
    const express = require('express');
    const mini = express();
    mini.get('/boom', async () => { throw new Error('boom'); });
    mini.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    const res = await request(mini).get('/boom').timeout(3000);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('boom');
  });

  it('exports email contacts that have dates', async () => {
    const created = await request(app).post('/api/email/contacts')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'export-check@example.com', name: 'Export Check' });
    expect(created.status).toBeLessThan(300);
    const res = await request(app).get('/api/email/contacts/export').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/spreadsheet|octet-stream/);
  });

  it('writes Date cells to xlsx and reads them back', async () => {
    const when = new Date('2026-12-15T10:30:00.000Z');
    const buf = await writeObjectsToXlsxBuffer([{ Email: 'a@example.com', Created: when }], 'Contacts');
    const file = path.join(os.tmpdir(), `xlsx-date-${process.pid}.xlsx`);
    fs.writeFileSync(file, buf);
    try {
      const { rawMatrix: matrix } = await readSpreadsheetMatrix(file);
      expect(matrix[1][0]).toBe('a@example.com');
      expect(new Date(matrix[1][1]).toISOString()).toBe(when.toISOString());
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
