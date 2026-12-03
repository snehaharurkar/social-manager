async function initializeSchemas() {
  const { runMigrations } = require('../db/migrator');
  await runMigrations();

  const { ensureExtendedSchema } = require('../services/schemaUpgrades');
  if (typeof ensureExtendedSchema === 'function') await ensureExtendedSchema();
  const { ensureEmailSchema } = require('../services/emailSchema');
  if (typeof ensureEmailSchema === 'function') await ensureEmailSchema();
  const { ensureWhatsAppSchema } = require('../services/whatsappSchema');
  if (typeof ensureWhatsAppSchema === 'function') await ensureWhatsAppSchema();
  const { ensureAuthSchema } = require('../middleware/auth');
  if (typeof ensureAuthSchema === 'function') await ensureAuthSchema();
}

module.exports = {
  initializeSchemas
};
