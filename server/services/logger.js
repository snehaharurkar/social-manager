const crypto = require('node:crypto');
const { sanitizeForLogs } = require('./cryptoVault');

const SENSITIVE_META_KEYS = new Set([
  'password', 'pass', 'token', 'access_token', 'refresh_token', 'secret',
  'api_key', 'apikey', 'authorization', 'cookie', 'master_key', 'smtp_pass', 'imap_pass'
]);

function redactObject(obj, depth = 0) {
  if (obj === null || obj === undefined) return obj;
  if (depth > 4) return '[TRUNCATED]';
  if (typeof obj === 'string') return sanitizeForLogs(obj);
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.slice(0, 25).map((item) => redactObject(item, depth + 1));

  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_META_KEYS.has(lower) || /(token|secret|password|apikey|api_key|auth_header)/i.test(lower)) {
      clean[k] = '[REDACTED]';
    } else if (lower === 'email' && typeof v === 'string' && v.includes('@')) {
      const [local, dom] = v.split('@');
      clean[k] = `${local.slice(0, 2)}***@${dom}`;
    } else if (/phone/i.test(lower) && typeof v === 'string' && v.length > 6) {
      clean[k] = `${v.slice(0, 3)}***${v.slice(-3)}`;
    } else {
      clean[k] = redactObject(v, depth + 1);
    }
  }
  return clean;
}

function writeStructuredLog(level, message, meta = {}) {
  if (process.env.NODE_ENV === 'test' && process.env.LOG_IN_TESTS !== 'true' && level !== 'error') {
    return;
  }
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: sanitizeForLogs(String(message || '')),
    ...redactObject(meta)
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

const logger = {
  info: (msg, meta) => writeStructuredLog('info', msg, meta),
  warn: (msg, meta) => writeStructuredLog('warn', msg, meta),
  error: (msg, meta) => writeStructuredLog('error', msg, meta),
  debug: (msg, meta) => {
    if (process.env.LOG_LEVEL === 'debug') writeStructuredLog('debug', msg, meta);
  }
};

function requestLoggerMiddleware(req, res, next) {
  const incomingId = req.headers['x-request-id'];
  const requestId = (typeof incomingId === 'string' && /^[a-zA-Z0-9._-]{4,64}$/.test(incomingId))
    ? incomingId
    : `req_${crypto.randomBytes(6).toString('hex')}`;

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
    logger.info('http_request', {
      requestId,
      workspaceId: req.user?.workspaceId || null,
      userId: req.user?.id || null,
      method: req.method,
      path: (req.originalUrl?.split('?')[0] || req.path).replace(/(\/webhook\/bsp\/[^/]+)\/[^/]+/, '$1/[token]'),
      status: res.statusCode,
      durationMs
    });
  });

  next();
}

module.exports = {
  logger,
  redactObject,
  requestLoggerMiddleware
};
