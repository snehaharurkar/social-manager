const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const writeXlsxFile = require('write-excel-file/node');
const { resetTestDatabase, createAppAndAdminSession, query } = require('./helpers/testHarness');

describe('Email Contacts Excel & CSV Import API integration (PostgreSQL)', () => {
  let app;
  let token;
  let workspaceId;
  let tmpDir;

  beforeAll(async () => {
    await resetTestDatabase();
    const session = await createAppAndAdminSession();
    app = session.app;
    token = session.token;
    workspaceId = session.workspaceId;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-import-int-'));
  }, 30000);

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('inspects and imports .xlsx contacts into PostgreSQL while preserving existing records', async () => {
    // Seed an existing contact to verify existing records are preserved & updated cleanly
    const seedRes = await request(app)
      .post('/api/email/contacts')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'existing@acme.com', name: 'Existing Contact', company: 'Old Co' });
    expect(seedRes.status).toBe(200);

    const sheet = [
      [{ value: 'Contact Name' }, { value: 'Email Address' }, { value: 'Contact Number' }, { value: 'Organization' }, { value: 'Designation' }, { value: 'Website' }],
      [{ value: 'Ada Lovelace' }, { value: 'ada@analytical.io' }, { value: '555-0101' }, { value: 'Analytical Engines' }, { value: 'Lead Architect' }, { value: 'https://analytical.io' }],
      [{ value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' }, { value: '' }],
      [{ value: 'Existing Contact' }, { value: 'existing@acme.com' }, { value: '555-0202' }, { value: 'Updated Co' }, { value: 'Director' }, { value: 'https://acme.com' }],
      [{ value: 'Ada Duplicate' }, { value: 'ADA@analytical.io' }, { value: '555-0101' }, { value: 'Analytical Engines' }, { value: 'CTO' }, { value: '' }],
      [{ value: 'Missing Email' }, { value: '' }, { value: '555-0999' }, { value: 'NoEmail Co' }, { value: 'Intern' }, { value: '' }]
    ];
    const xlsxBuf = await writeXlsxFile(sheet, { sheet: 'Contacts' }).toBuffer();
    const xlsxPath = path.join(tmpDir, 'import_test.xlsx');
    fs.writeFileSync(xlsxPath, xlsxBuf);

    // Step 1: Inspect endpoint returns headers, suggestedMapping, and populated rows
    const inspectRes = await request(app)
      .post('/api/email/contacts/import/inspect')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', xlsxPath);

    expect(inspectRes.status).toBe(200);
    expect(inspectRes.body.success).toBe(true);
    expect(inspectRes.body.headers).toEqual([
      'Contact Name', 'Email Address', 'Contact Number', 'Organization', 'Designation', 'Website'
    ]);
    expect(inspectRes.body.rows).toHaveLength(4);
    expect(inspectRes.body.suggestedMapping).toMatchObject({
      email: 'Email Address',
      name: 'Contact Name',
      phone: 'Contact Number',
      company: 'Organization',
      job_title: 'Designation',
      website: 'Website'
    });

    // Step 2: Confirm import saves contacts to PostgreSQL
    const importRes = await request(app)
      .post('/api/email/contacts/import')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filePath: inspectRes.body.filePath,
        mapping: inspectRes.body.suggestedMapping
      });

    expect(importRes.status).toBe(200);
    expect(importRes.body.success).toBe(true);
    expect(importRes.body.created).toBe(1);
    expect(importRes.body.updated).toBe(2); // existing@acme.com + duplicate ada@analytical.io merged
    expect(importRes.body.skippedInvalid).toBe(1);

    const dbContacts = await query(
      'SELECT email, name, company, phone, job_title, custom_fields_json FROM email_contacts WHERE workspace_id = $1 ORDER BY email ASC',
      [workspaceId]
    );
    expect(dbContacts).toHaveLength(2);
    const ada = dbContacts.find((c) => c.email === 'ada@analytical.io');
    expect(ada).toBeTruthy();
    expect(ada.phone).toBe('555-0101');
    expect(ada.company).toBe('Analytical Engines');
    expect(ada.custom_fields_json).toMatchObject({ website: 'https://analytical.io' });
  });

  it('rejects invalid file extensions with HTTP 400 JSON error on inspect', async () => {
    const badPath = path.join(tmpDir, 'bad.pdf');
    fs.writeFileSync(badPath, '%PDF-1.4 invalid');

    const res = await request(app)
      .post('/api/email/contacts/import/inspect')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', badPath);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/Unsupported file format/i);
  });
});
