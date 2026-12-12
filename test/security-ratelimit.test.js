'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAllowedOrigins,
  buildCorsOptions,
  createRateLimiter,
  requireAuthedActor,
  securityHeadersMiddleware,
  requireAdminKey
} = require('../security');

function mockRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    setHeader(k, v) {
      headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('buildCorsOptions permits all when CORS_ORIGINS is unset', () => {
  assert.equal(parseAllowedOrigins(''), null);
  const opts = buildCorsOptions('');
  assert.equal(opts.origin, true);
});

test('buildCorsOptions enforces allowlist while allowing native no-Origin requests', () => {
  const opts = buildCorsOptions('https://soundsip.app, http://localhost:3000');
  assert.equal(typeof opts.origin, 'function');

  let err = null;
  let allowed = null;
  opts.origin(undefined, (e, ok) => {
    err = e;
    allowed = ok;
  });
  assert.equal(err, null);
  assert.equal(allowed, true);

  opts.origin('https://soundsip.app', (e, ok) => {
    err = e;
    allowed = ok;
  });
  assert.equal(err, null);
  assert.equal(allowed, true);

  opts.origin('https://evil.example', (e, ok) => {
    err = e;
    allowed = ok;
  });
  assert.ok(err instanceof Error);
  assert.equal(err.status, 403);
  assert.equal(allowed, undefined);
});

test('createRateLimiter enforces max requests per window and resets after windowMs', () => {
  let now = 1000;
  const limiter = createRateLimiter({
    windowMs: 10_000,
    max: 2,
    keyPrefix: 'test',
    nowFn: () => now
  });

  const reqA = { ip: '1.2.3.4', headers: {} };
  const reqB = { ip: '5.6.7.8', headers: {} };

  let nextCalls = 0;
  const res1 = mockRes();
  limiter(reqA, res1, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 1);
  assert.equal(res1.headers['X-RateLimit-Remaining'], '1');

  const res2 = mockRes();
  limiter(reqA, res2, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 2);
  assert.equal(res2.headers['X-RateLimit-Remaining'], '0');

  const res3 = mockRes();
  limiter(reqA, res3, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 2);
  assert.equal(res3.statusCode, 429);
  assert.ok(res3.headers['Retry-After']);

  // Independent IP still allowed
  const resB = mockRes();
  limiter(reqB, resB, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 3);

  // Window advances -> reqA allowed again
  now += 10_001;
  const res4 = mockRes();
  limiter(reqA, res4, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 4);
});

test('requireAuthedActor rejects missing auth and mismatched uid', async () => {
  const uuidOrNull = (v) =>
    typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : null;

  const r1 = mockRes();
  const a1 = await requireAuthedActor(
    { query: {} },
    r1,
    async () => null,
    uuidOrNull
  );
  assert.equal(a1, null);
  assert.equal(r1.statusCode, 401);

  const userA = '11111111-1111-1111-1111-111111111111';
  const userB = '22222222-2222-2222-2222-222222222222';

  const r2 = mockRes();
  const a2 = await requireAuthedActor(
    { query: { uid: userB } },
    r2,
    async () => ({ id: userA }),
    uuidOrNull
  );
  assert.equal(a2, null);
  assert.equal(r2.statusCode, 403);

  const r3 = mockRes();
  const a3 = await requireAuthedActor(
    { query: { uid: userA } },
    r3,
    async () => ({ id: userA }),
    uuidOrNull
  );
  assert.equal(a3, userA);
  assert.equal(r3.statusCode, 200);
});

test('securityHeadersMiddleware sets baseline hardening headers', () => {
  const res = mockRes();
  let nextCalled = false;
  securityHeadersMiddleware({}, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['X-Frame-Options'], 'DENY');
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
});

test('requireAdminKey enforces x-admin-key or Bearer token when configured', () => {
  const open = requireAdminKey('');
  let passed = false;
  open({ headers: {} }, mockRes(), () => {
    passed = true;
  });
  assert.equal(passed, true);

  const locked = requireAdminKey('secret-123');
  const deniedRes = mockRes();
  let deniedNext = false;
  locked({ headers: {} }, deniedRes, () => {
    deniedNext = true;
  });
  assert.equal(deniedNext, false);
  assert.equal(deniedRes.statusCode, 403);

  let headerOk = false;
  locked({ headers: { 'x-admin-key': 'secret-123' } }, mockRes(), () => {
    headerOk = true;
  });
  assert.equal(headerOk, true);

  let bearerOk = false;
  locked({ headers: { authorization: 'Bearer secret-123' } }, mockRes(), () => {
    bearerOk = true;
  });
  assert.equal(bearerOk, true);
});
