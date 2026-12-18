'use strict';

const crypto = require('crypto');

/**
 * Parse a comma-separated CORS_ORIGINS env string into a normalized Set.
 * Empty/unset returns null.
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
 * Defaults to fail-closed (`origin: false`, blocking browser cross-origin reads
 * while keeping native clients without an Origin header unaffected).
 */
function buildCorsOptions(rawEnv = process.env.CORS_ORIGINS) {
  const allowlist = parseAllowedOrigins(rawEnv);
  if (!allowlist) {
    return { origin: false };
  }
  if (allowlist.has('*')) {
    return { origin: '*', credentials: false };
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
function timingSafeEqualStrings(a, b) {
  const da = crypto.createHash('sha256').update(String(a || '')).digest();
  const db = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Guard internal/diagnostic/release endpoints with `ADMIN_API_KEY`.
 * Fails closed (503) when `ADMIN_API_KEY` is unset.
 */
function requireAdminKey(envKey = process.env.ADMIN_API_KEY) {
  return function adminKeyMiddleware(req, res, next) {
    const expected = String(envKey || '').trim();
    if (!expected) {
      return res.status(503).json({ error: 'Admin key not configured.' });
    }
    const header = String((req && req.headers && req.headers['x-admin-key']) || '').trim();
    const bearer = String((req && req.headers && req.headers.authorization) || '');
    const token = bearer.startsWith('Bearer ') ? bearer.slice(7).trim() : '';
    if ((header && timingSafeEqualStrings(header, expected)) ||
        (token && timingSafeEqualStrings(token, expected))) {
      return next();
    }
    return res.status(403).json({ error: 'Admin key required.' });
  };
}

/**
 * Resolve verified user id only when Bearer auth succeeds (ignoring spoofed ?uid=).
 */
async function resolveVerifiedUid(req, getAuthedUserFn, uuidOrNullFn) {
  if (typeof getAuthedUserFn !== 'function') return null;
  const authed = await getAuthedUserFn(req).catch(() => null);
  if (!authed || !authed.id) return null;
  const uid = typeof uuidOrNullFn === 'function' ? uuidOrNullFn(authed.id) : authed.id;
  if (!uid) return null;
  const requestedUid =
    req && req.query && typeof uuidOrNullFn === 'function'
      ? uuidOrNullFn(req.query.uid)
      : null;
  if (requestedUid && requestedUid !== uid) return null;
  return uid;
}

function normalizeBearerToken(token) {
  return String(token || '').replace(/^(?:Bearer\s+)+/i, '').trim();
}

function isSafeOwnedStoragePath(storagePath, actor) {
  if (typeof storagePath !== 'string' || !actor) return false;
  const normalized = storagePath.trim();
  if (!normalized || normalized.startsWith('/') || normalized.includes('\\') || normalized.includes('..')) {
    return false;
  }
  return normalized.startsWith(actor + '/') && normalized.length > actor.length + 1;
}

module.exports = {
  parseAllowedOrigins,
  buildCorsOptions,
  getClientIp,
  createRateLimiter,
  requireAuthedActor,
  resolveVerifiedUid,
  securityHeadersMiddleware,
  requireAdminKey,
  timingSafeEqualStrings,
  normalizeBearerToken,
  isSafeOwnedStoragePath
};
