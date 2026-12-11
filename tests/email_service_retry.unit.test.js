const { isRetryableNetworkError } = require('../server/services/emailService');

describe('email provider retry safety', () => {
  it('retries explicit throttling and failures that occur before connection', () => {
    expect(isRetryableNetworkError({ statusCode: 429 })).toBe(true);
    expect(isRetryableNetworkError({ message: 'Provider rate limit reached' })).toBe(true);
    expect(isRetryableNetworkError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isRetryableNetworkError({ code: 'ENOTFOUND' })).toBe(true);
  });

  it('does not automatically retry uncertain delivery outcomes', () => {
    expect(isRetryableNetworkError({ code: 'ETIMEDOUT' })).toBe(false);
    expect(isRetryableNetworkError({ code: 'ECONNRESET' })).toBe(false);
    expect(isRetryableNetworkError({ statusCode: 503 })).toBe(false);
  });
});
