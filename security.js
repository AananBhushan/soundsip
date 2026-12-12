'use strict';

/**
 * Parse a comma-separated CORS_ORIGINS env string into a normalized Set.
 * Empty/unset returns null (permissive fallback for native & local dev).
 */
function parseAllowedOrigins(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const items = s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  return items.length ? new Set(items) : null;
}

/**
 * Build express `cors` options from `CORS_ORIGINS` env.
 * Requests without an Origin header (native Android/Desktop/curl) are always allowed.
 */
function buildCorsOptions(rawEnv = process.env.CORS_ORIGINS) {
  const allowlist = parseAllowedOrigins(rawEnv);
  if (!allowlist || allowlist.has('*')) {
    return { origin: true, credentials: true };
  }
  return {
    origin(origin, callback) {
      if (!origin || allowlist.has(origin)) {
        return callback(null, true);
      }
      const err = new Error('Not allowed by CORS');
      err.status = 403;
      return callback(err);
    },
    credentials: true
  };
}

function getClientIp(req) {
  const fwd = req && req.headers && req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
}

/**
 * Create a lightweight sliding-window in-memory Express rate limiter.
 * Periodically prunes expired buckets to avoid unbounded memory growth.
 */
function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  keyPrefix = 'rl',
  keyFn = getClientIp,
  message = 'Too many requests, please try again later.',
  nowFn = Date.now
} = {}) {
  const buckets = new Map();
  let ops = 0;

  function prune(now) {
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(k);
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = nowFn();
    ops += 1;
    if (ops % 250 === 0) prune(now);

    const rawKey = String(keyFn(req) || 'unknown');
    const key = `${keyPrefix}:${rawKey}`;
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const resetSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    if (res && typeof res.setHeader === 'function') {
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetSec));
    }

    if (entry.count > max) {
      if (res && typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(resetSec));
      }
      return res.status(429).json({ error: message });
    }

    return next();
  };
}

/**
 * Strictly resolve the authenticated user from a verified Bearer token.
 * Rejects unauthenticated callers (401) and mismatched `?uid=` queries (403).
 */
async function requireAuthedActor(req, res, getAuthedUserFn, uuidOrNullFn) {
  const authed = await getAuthedUserFn(req);
  if (!authed || !authed.id) {
    res.status(401).json({ error: 'Authentication required.' });
    return null;
  }
  const requestedUid =
    req && req.query && typeof uuidOrNullFn === 'function'
      ? uuidOrNullFn(req.query.uid)
      : null;
  if (requestedUid && requestedUid !== authed.id) {
    res.status(403).json({ error: 'Cannot access another user\'s data.' });
    return null;
  }
  return authed.id;
}

function securityHeadersMiddleware(_req, res, next) {
  if (res && typeof res.setHeader === 'function') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
  }
  return next();
}

/**
 * Guard internal/diagnostic endpoints with `ADMIN_API_KEY` when configured.
 * If `ADMIN_API_KEY` is unset, allows requests (preserving local dev compatibility).
 */
function requireAdminKey(envKey = process.env.ADMIN_API_KEY) {
  return function adminKeyMiddleware(req, res, next) {
    const expected = String(envKey || '').trim();
    if (!expected) return next();
    const header = (req && req.headers && req.headers['x-admin-key']) || '';
    const bearer = (req && req.headers && req.headers.authorization) || '';
    const token = bearer.startsWith('Bearer ') ? bearer.slice(7).trim() : '';
    if (header === expected || token === expected) return next();
    return res.status(403).json({ error: 'Admin key required.' });
  };
}

module.exports = {
  parseAllowedOrigins,
  buildCorsOptions,
  getClientIp,
  createRateLimiter,
  requireAuthedActor,
  securityHeadersMiddleware,
  requireAdminKey
};
