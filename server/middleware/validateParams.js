// Rejects route params that must be positive integer ids (bigint columns) before they reach Postgres.
// Without this, a value like "abc" makes the query throw "invalid input syntax for type bigint"
// and the route answers 500 with the raw database error.
const POSITIVE_INT = /^[1-9]\d{0,17}$/;

function requireNumericParams(...names) {
  return (req, res, next) => {
    for (const name of names) {
      if (!POSITIVE_INT.test(String(req.params[name] ?? ''))) {
        return res.status(400).json({ success: false, error: `Invalid ${name}.` });
      }
    }
    return next();
  };
}

module.exports = { requireNumericParams };
