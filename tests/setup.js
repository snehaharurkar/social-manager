const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

if (!process.env.TEST_DATABASE_URL || !process.env.TEST_DATABASE_URL.trim()) {
  throw new Error('TEST_DATABASE_URL must be configured in .env before running tests.');
}

const parsedTestUrl = new URL(process.env.TEST_DATABASE_URL);
const testDbName = parsedTestUrl.pathname.replace(/^\//, '');
if (!testDbName || testDbName === 'socialmanager') {
  throw new Error(`Refusing to run test suite against non-test database: "${testDbName}"`);
}

// Force all backend modules to use the isolated PostgreSQL test database and isolated pg-boss schema
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.PGBOSS_SCHEMA = process.env.TEST_PGBOSS_SCHEMA || 'pgboss_test';
process.env.AUTH_REQUIRED = 'true';
process.env.WEBHOOK_STRICT_MODE = 'true';
process.env.MEDIA_STORAGE_DRIVER = 'local';
process.env.DISABLE_WORKER_POLLERS = 'true';
process.env.SOCIALMANAGER_MASTER_KEY = process.env.SOCIALMANAGER_MASTER_KEY || 'a'.repeat(64);
process.env.AUTH_JWT_SECRET = process.env.AUTH_JWT_SECRET || 'b'.repeat(64);
process.env.OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || 'c'.repeat(64);

const { mswServer } = require('./helpers/mswServer');

beforeAll(() => {
  mswServer.listen({
    onUnhandledRequest(req, print) {
      if (req.url.startsWith('http://127.0.0.1') || req.url.startsWith('http://localhost')) {
        return;
      }
      print.warning();
    }
  });
});

afterEach(() => {
  mswServer.resetHandlers();
});

afterAll(() => {
  mswServer.close();
});
