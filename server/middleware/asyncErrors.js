// Express 4 ignores the promise an async route handler returns. If the handler rejects outside its
// own try/catch, no response is ever sent and the browser waits until it times out. Requiring this
// file once sends those rejections to the app's error handler, so the caller gets a 500 answer.
const Layer = require('express/lib/router/layer');
const { logger } = require('../services/logger');

const PATCHED = Symbol.for('socialmanager.asyncErrorsPatched');

if (!Layer.prototype[PATCHED]) {
  Layer.prototype[PATCHED] = true;
  const original = Layer.prototype.handle_request;

  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next);
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          if (res.headersSent) {
            logger.error('async_route_failed_after_response', { path: req.originalUrl?.split('?')[0], error: err?.message });
            if (!res.writableEnded) res.end();
            return;
          }
          next(err || new Error('Request failed'));
        });
      }
    } catch (err) {
      next(err);
    }
  };
}
