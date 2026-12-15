const request = require('supertest');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

// These GET routes query bigint id columns. A non-numeric id used to reach Postgres
// and come back as a 500 with the raw "invalid input syntax for type bigint" error.
const ROUTES = [
  '/api/calling/leads/:id',
  '/api/calling/campaigns/:id',
  '/api/calling/campaigns/:id/export',
  '/api/email/campaigns/:id/recipients',
  '/api/whatsapp/campaigns/:id/recipients',
  '/api/email/messages/:id/attachments/att1'
];

describe('numeric id validation on GET routes', () => {
  let app;
  let token;

  beforeAll(async () => {
    await resetTestDatabase();
    ({ app, token } = await createAppAndAdminSession());
  });

  it.each(ROUTES)('%s answers 400 for a non-numeric id, without database details', async (route) => {
    for (const bad of ['abc', '00000000-0000-0000-0000-000000000000', '-1', '0', '1.5']) {
      const res = await request(app)
        .get(route.replace(':id', encodeURIComponent(bad)))
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toMatch(/invalid input syntax|bigint/i);
    }
  });

  it.each(ROUTES)('%s does not answer 500 for a numeric id that does not exist', async (route) => {
    const res = await request(app)
      .get(route.replace(':id', '987654321'))
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBeLessThan(500);
  });
});
