const dns = require('node:dns');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { getSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');

const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  '169.254.169.254'
]);

const INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback'
]);

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function inCidr4(ipInt, networkStr, prefixLen) {
  const netInt = ipv4ToInt(networkStr);
  if (ipInt === null || netInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~((1 << (32 - prefixLen)) - 1)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

function isBlockedIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return (
    inCidr4(ipInt, '0.0.0.0', 8) ||       // Unspecified / current network
    inCidr4(ipInt, '10.0.0.0', 8) ||      // RFC1918 Private
    inCidr4(ipInt, '100.64.0.0', 10) ||   // CGNAT (RFC6598)
    inCidr4(ipInt, '127.0.0.0', 8) ||     // Loopback
    inCidr4(ipInt, '169.254.0.0', 16) ||  // Link-local & Cloud Metadata
    inCidr4(ipInt, '172.16.0.0', 12) ||   // RFC1918 Private
    inCidr4(ipInt, '192.0.0.0', 24) ||    // IETF Protocol Assignments
    inCidr4(ipInt, '192.0.2.0', 24) ||    // TEST-NET-1
    inCidr4(ipInt, '192.88.99.0', 24) ||  // 6to4 Relay Anycast
    inCidr4(ipInt, '192.168.0.0', 16) ||  // RFC1918 Private
    inCidr4(ipInt, '198.18.0.0', 15) ||   // Benchmarking
    inCidr4(ipInt, '198.51.100.0', 24) || // TEST-NET-2
    inCidr4(ipInt, '203.0.113.0', 24) ||  // TEST-NET-3
    inCidr4(ipInt, '224.0.0.0', 4) ||     // Multicast
    inCidr4(ipInt, '240.0.0.0', 4)        // Reserved / Broadcast
  );
}

function isMetadataIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return false;
  return inCidr4(ipInt, '169.254.0.0', 16);
}

function normalizeIpv6(rawIp) {
  let s = String(rawIp || '').trim().toLowerCase();
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  return s;
}

function extractMappedIpv4FromIpv6(ip6) {
  const s = normalizeIpv6(ip6);
  // Dotted v4 suffix e.g. ::ffff:127.0.0.1
  const dotted = s.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (dotted && net.isIPv4(dotted[1])) return dotted[1];

  // Expand compressed :: groups to inspect hex ::ffff:xxxx:yyyy
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  if (parts.length === 2 && left.length + right.length <= 8) {
    const missing = 8 - (left.length + right.length);
    const full = [...left, ...Array(missing).fill('0'), ...right].map((h) => parseInt(h, 16));
    if (full.length === 8 && full.slice(0, 5).every((v) => v === 0) && full[5] === 0xffff) {
      return `${(full[6] >> 8) & 0xff}.${full[6] & 0xff}.${(full[7] >> 8) & 0xff}.${full[7] & 0xff}`;
    }
  }
  return null;
}

function isBlockedIp(rawIp) {
  const clean = normalizeIpv6(rawIp);
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    return isBlockedIpv4(clean);
  }
  if (ipVersion === 6) {
    const mapped4 = extractMappedIpv4FromIpv6(clean);
    if (mapped4) return isBlockedIpv4(mapped4);

    if (clean === '::' || clean === '0:0:0:0:0:0:0:0' || clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
      return true;
    }
    const firstHextet = parseInt((clean.split(':')[0] || '0'), 16);
    if (!Number.isNaN(firstHextet)) {
      if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local (ULA)
      if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-local
      if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    }
    return false;
  }
  return true;
}

function isAlwaysBlockedMetadataIpOrHost(hostname) {
  const clean = normalizeIpv6(hostname).replace(/\.+$/, '');
  if (ALWAYS_BLOCKED_HOSTNAMES.has(clean)) return true;
  if (net.isIPv4(clean) && isMetadataIpv4(clean)) return true;
  if (net.isIPv6(clean)) {
    const mapped = extractMappedIpv4FromIpv6(clean);
    if (mapped && isMetadataIpv4(mapped)) return true;
  }
  return false;
}

async function getTrustedInternalHosts(workspaceId = null) {
  const combined = [];
  if (process.env.TRUSTED_INTERNAL_HOSTS) {
    combined.push(...String(process.env.TRUSTED_INTERNAL_HOSTS).split(/[\s,;]+/));
  }
  if (workspaceId !== false) {
    try {
      const wsId = getCurrentWorkspaceId(workspaceId);
      const saved = await getSetting('TRUSTED_INTERNAL_HOSTS', wsId);
      if (saved) {
        combined.push(...String(saved).split(/[\s,;]+/));
      }
    } catch {}
  }

  const out = new Set();
  for (const item of combined) {
    const normalized = String(item || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (normalized) out.add(normalized);
  }
  return out;
}

function isHostTrusted(hostname, port, trustedSet) {
  const cleanHost = normalizeIpv6(hostname).replace(/\.+$/, '');
  if (!cleanHost || trustedSet.size === 0) return false;
  if (isAlwaysBlockedMetadataIpOrHost(cleanHost)) return false;
  if (trustedSet.has(cleanHost)) return true;
  if (port && trustedSet.has(`${cleanHost}:${port}`)) return true;
  return false;
}

async function assertSafePublicHostname(hostname, { workspaceId = null, port = '', dnsLookupFn = null } = {}) {
  const cleanHost = normalizeIpv6(hostname).replace(/\.+$/, '');
  if (!cleanHost) {
    throw new Error('SSRF blocked: target hostname is empty.');
  }
  if (isAlwaysBlockedMetadataIpOrHost(cleanHost)) {
    throw new Error(`SSRF blocked: metadata/link-local target "${cleanHost}" is prohibited.`);
  }

  const trustedSet = await getTrustedInternalHosts(workspaceId);
  const trusted = isHostTrusted(cleanHost, port, trustedSet);

  if (net.isIP(cleanHost)) {
    if (isBlockedIp(cleanHost) && !trusted) {
      throw new Error(`SSRF blocked: private or loopback IP "${cleanHost}" is prohibited.`);
    }
    return { hostname: cleanHost, trusted, resolvedAddresses: [{ address: cleanHost, family: net.isIP(cleanHost) }] };
  }

  if (
    !trusted &&
    (INTERNAL_HOSTNAMES.has(cleanHost) ||
      cleanHost.endsWith('.local') ||
      cleanHost.endsWith('.internal') ||
      cleanHost.endsWith('.localhost') ||
      cleanHost.endsWith('.arpa'))
  ) {
    throw new Error(`SSRF blocked: internal hostname "${cleanHost}" is prohibited.`);
  }

  const lookup = dnsLookupFn || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));
  let records;
  try {
    records = await lookup(cleanHost);
  } catch (err) {
    throw new Error(`SSRF blocked: failed DNS resolution for "${cleanHost}" (${err.message}).`);
  }

  const normalizedRecords = (Array.isArray(records) ? records : [records]).filter((r) => r && r.address);
  if (normalizedRecords.length === 0) {
    throw new Error(`SSRF blocked: no DNS addresses returned for "${cleanHost}".`);
  }

  for (const rec of normalizedRecords) {
    if (isAlwaysBlockedMetadataIpOrHost(rec.address)) {
      throw new Error(`SSRF blocked: hostname "${cleanHost}" resolved to forbidden metadata IP "${rec.address}".`);
    }
    if (!trusted && isBlockedIp(rec.address)) {
      throw new Error(`SSRF blocked: DNS rebinding/private IP detected ("${cleanHost}" -> "${rec.address}").`);
    }
  }

  return { hostname: cleanHost, trusted, resolvedAddresses: normalizedRecords };
}

async function assertSafeTargetUrl(rawUrl, opts = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('SSRF blocked: URL must be a non-empty string.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`SSRF blocked: invalid URL "${rawUrl}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF blocked: unsupported URL protocol "${parsed.protocol}". Only http/https are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('SSRF blocked: embedded credentials in URL are prohibited.');
  }

  const check = await assertSafePublicHostname(parsed.hostname, { ...opts, port: parsed.port });
  return { url: parsed, ...check };
}

async function pinnedNodeRequest(targetUrl, reqInit, resolvedAddresses, timeoutMs) {
  const isHttps = targetUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const primary = resolvedAddresses[0];

  const headersObj = {};
  if (reqInit.headers instanceof Headers) {
    for (const [k, v] of reqInit.headers.entries()) {
      headersObj[k] = v;
    }
  } else if (reqInit.headers && typeof reqInit.headers === 'object') {
    Object.assign(headersObj, reqInit.headers);
  }

  let bodyBuf = null;
  if (reqInit.body !== undefined && reqInit.body !== null) {
    if (Buffer.isBuffer(reqInit.body) || reqInit.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(reqInit.body);
    } else if (typeof reqInit.body === 'string') {
      bodyBuf = Buffer.from(reqInit.body);
    }
  }

  return await new Promise((resolve, reject) => {
    const req = transport.request(
      targetUrl,
      {
        method: reqInit.method || 'GET',
        headers: headersObj,
        timeout: timeoutMs > 0 ? timeoutMs : undefined,
        lookup: (_hostname, options, cb) => {
          if (options?.all) {
            return cb(null, resolvedAddresses.map((r) => ({ address: r.address, family: r.family || net.isIP(r.address) || 4 })));
          }
          return cb(null, primary.address, primary.family || net.isIP(primary.address) || 4);
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const status = res.statusCode || 200;
          const nullBody = status === 204 || status === 205 || status === 304 || status === 101;
          const webHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers || {})) {
            if (Array.isArray(v)) {
              for (const item of v) webHeaders.append(k, item);
            } else if (v !== undefined) {
              webHeaders.set(k, String(v));
            }
          }
          resolve(new Response(nullBody ? null : buf, { status, statusText: res.statusMessage || '', headers: webHeaders }));
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`SSRF safeFetch timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (reqInit.signal) {
      if (reqInit.signal.aborted) {
        req.destroy(reqInit.signal.reason || new Error('Aborted'));
        return;
      }
      reqInit.signal.addEventListener('abort', () => req.destroy(reqInit.signal.reason || new Error('Aborted')), { once: true });
    }
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * SSRF-safe HTTP fetch wrapper with DNS validation, DNS-rebinding prevention,
 * and manual redirect target verification.
 */
async function safeFetch(rawUrl, fetchOptions = {}, guardOpts = {}) {
  const {
    maxRedirects = 5,
    timeoutMs = 30000,
    fetchImpl = null,
    usePinnedSocket = process.env.NODE_ENV !== 'test' && !fetchImpl,
    ...hostOpts
  } = guardOpts;

  const doFetch = fetchImpl || globalThis.fetch;
  let currentUrl = rawUrl;
  let currentOptions = { ...fetchOptions };
  const visitedOrigin = (() => {
    try { return new URL(rawUrl).origin; } catch { return ''; }
  })();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertSafeTargetUrl(currentUrl, hostOpts);
    const hopOrigin = validated.url.origin;

    const reqHeaders = new Headers(currentOptions.headers || {});
    if (hop > 0 && visitedOrigin && hopOrigin !== visitedOrigin) {
      reqHeaders.delete('authorization');
      reqHeaders.delete('cookie');
    }

    const reqInit = {
      ...currentOptions,
      headers: reqHeaders,
      redirect: 'manual'
    };
    if (!reqInit.signal && typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
      reqInit.signal = AbortSignal.timeout(timeoutMs);
    }

    const canUsePinned =
      usePinnedSocket &&
      (reqInit.body === undefined ||
        reqInit.body === null ||
        typeof reqInit.body === 'string' ||
        Buffer.isBuffer(reqInit.body) ||
        reqInit.body instanceof Uint8Array);

    const res = canUsePinned
      ? await pinnedNodeRequest(validated.url, reqInit, validated.resolvedAddresses, timeoutMs)
      : await doFetch(validated.url.toString(), reqInit);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) {
        return res;
      }
      if (hop >= maxRedirects) {
        throw new Error(`SSRF blocked: exceeded maximum redirect limit (${maxRedirects}).`);
      }
      currentUrl = new URL(location, validated.url).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && String(currentOptions.method || 'GET').toUpperCase() === 'POST')) {
        currentOptions = { ...currentOptions, method: 'GET', body: undefined };
      }
      continue;
    }

    return res;
  }

  throw new Error('SSRF blocked: redirect loop aborted.');
}

module.exports = {
  isBlockedIp,
  isAlwaysBlockedMetadataIpOrHost,
  getTrustedInternalHosts,
  assertSafePublicHostname,
  assertSafeTargetUrl,
  safeFetch
};
