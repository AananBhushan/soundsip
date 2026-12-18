'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerBattleRoutes, sanitizeRoomRow, allowlistBattleFields } = require('../routes/battle');

function createHarness() {
  const routes = [];
  const app = {
    get: (p, h) => routes.push({ method: 'GET', pattern: p, handler: h }),
    post: (p, h) => routes.push({ method: 'POST', pattern: p, handler: h }),
    patch: (p, h) => routes.push({ method: 'PATCH', pattern: p, handler: h }),
    put: (p, h) => routes.push({ method: 'PUT', pattern: p, handler: h }),
    delete: (p, h) => routes.push({ method: 'DELETE', pattern: p, handler: h })
  };

  const rooms = new Map();
  const players = new Map();
  let playerSeq = 1;

  const USER_A = '11111111-1111-1111-1111-111111111111';
  const USER_B = '22222222-2222-2222-2222-222222222222';

  registerBattleRoutes(app, {
    requireSupabase: () => true,
    uuidOrNull: (v) => (/^[0-9a-f-]{36}$/i.test(String(v || '')) ? String(v) : null),
    storageUrl: (b, p) => `https://cdn.example/${b}/${p}`,
    requireAuthedActor: async (req, res) => {
      const uid = req.headers && req.headers['x-test-uid'];
      if (!uid) {
        res.status(401).json({ error: 'Authentication required.' });
        return null;
      }
      return uid;
    },
    supabaseGet: async (path) => {
      if (path.startsWith('battle_rooms?')) {
        const m = path.match(/id=eq\.([^&]+)/);
        const row = m ? rooms.get(decodeURIComponent(m[1])) : null;
        return row ? [row] : [];
      }
      if (path.startsWith('battle_players?')) {
        const idMatch = path.match(/id=eq\.([^&]+)/);
        if (idMatch) {
          const p = players.get(decodeURIComponent(idMatch[1]));
          return p ? [p] : [];
        }
        const rm = path.match(/room_id=eq\.([^&]+)/);
        const um = path.match(/user_id=eq\.([^&]+)/);
        let list = [...players.values()];
        if (rm) list = list.filter((p) => p.room_id === decodeURIComponent(rm[1]));
        if (um) list = list.filter((p) => p.user_id === decodeURIComponent(um[1]));
        return list;
      }
      return [];
    },
    supabaseReq: async (method, path, body) => {
      if (path.startsWith('battle_rooms') && method === 'POST') {
        rooms.set(body.id, Object.assign({}, body));
        return { ok: true, status: 201, body: [body] };
      }
      if (path.startsWith('battle_rooms') && method === 'PATCH') {
        const m = path.match(/id=eq\.([^&]+)/);
        const cur = rooms.get(decodeURIComponent(m[1]));
        const next = Object.assign({}, cur, body);
        rooms.set(next.id, next);
        return { ok: true, status: 200, body: [next] };
      }
      if (path.startsWith('battle_players') && method === 'POST') {
        const id = 'p-' + playerSeq++;
        const row = Object.assign({ id }, body);
        players.set(id, row);
        return { ok: true, status: 201, body: [row] };
      }
      if (path.startsWith('battle_votes') && method === 'POST') {
        return { ok: true, status: 201, body: [] };
      }
      return { ok: true, status: 200, body: [] };
    }
  });

  async function call(method, url, { headers = {}, body = {}, query = {} } = {}) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const parts = r.pattern.split('/').filter(Boolean);
      const actual = url.split('/').filter(Boolean);
      if (parts.length !== actual.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i].startsWith(':')) params[parts[i].slice(1)] = actual[i];
        else if (parts[i] !== actual[i]) { ok = false; break; }
      }
      if (!ok) continue;
      const res = {
        statusCode: 200,
        body: null,
        status(c) { this.statusCode = c; return this; },
        json(d) { this.body = d; return this; }
      };
      await r.handler({ params, headers, body, query }, res);
      return res;
    }
    throw new Error(`No route for ${method} ${url}`);
  }

  return { call, USER_A, USER_B };
}

test('Battle helpers strip internal host uid and allowlist patch keys', () => {
  const sanitized = sanitizeRoomRow({ id: 'ABC123', config: { rounds: 3, _host_uid: 'secret-uuid' } });
  assert.deepEqual(sanitized.config, { rounds: 3 });

  const filtered = allowlistBattleFields({ status: 'voting', id: 'HACKED', current_round: 2 }, ['status', 'current_round']);
  assert.deepEqual(filtered, { status: 'voting', current_round: 2 });
});

test('Battle routes enforce authentication, host ownership, and player identity', async () => {
  const { call, USER_A, USER_B } = createHarness();

  // Unauthenticated room creation rejected (401)
  const anonRes = await call('POST', '/api/battle/rooms', { body: { id: 'ROOM01' } });
  assert.equal(anonRes.statusCode, 401);

  // User A creates room (clean response without _host_uid)
  const createRes = await call('POST', '/api/battle/rooms', {
    headers: { 'x-test-uid': USER_A },
    body: { id: 'ROOM01', config: { rounds: 2 } }
  });
  assert.equal(createRes.statusCode, 200);
  assert.equal(createRes.body.config._host_uid, undefined);

  // User A joins as host; User B cannot hijack host role or patch room
  const hostPlayer = await call('POST', '/api/battle/rooms/ROOM01/players', {
    headers: { 'x-test-uid': USER_A },
    body: { nickname: 'Alice', role: 'host' }
  });
  assert.equal(hostPlayer.statusCode, 200);
  assert.equal(hostPlayer.body.user_id, USER_A);

  const hijackerJoin = await call('POST', '/api/battle/rooms/ROOM01/players', {
    headers: { 'x-test-uid': USER_B },
    body: { nickname: 'Mallory', role: 'host' }
  });
  assert.equal(hijackerJoin.statusCode, 403);

  const userBPlayer = await call('POST', '/api/battle/rooms/ROOM01/players', {
    headers: { 'x-test-uid': USER_B },
    body: { nickname: 'Bob', role: 'contestant', user_id: USER_A }
  });
  assert.equal(userBPlayer.statusCode, 200);
  assert.equal(userBPlayer.body.user_id, USER_B);

  const nonHostPatch = await call('PATCH', '/api/battle/rooms/ROOM01', {
    headers: { 'x-test-uid': USER_B },
    body: { status: 'ended' }
  });
  assert.equal(nonHostPatch.statusCode, 403);

  // User B cannot vote using Alice's voter_id
  const spoofVote = await call('PUT', '/api/battle/rooms/ROOM01/votes', {
    headers: { 'x-test-uid': USER_B },
    body: { round: 1, voter_id: hostPlayer.body.id, submission_id: 'sub-1' }
  });
  assert.equal(spoofVote.statusCode, 403);

  // User A can update room cleanly
  const hostPatch = await call('PATCH', '/api/battle/rooms/ROOM01', {
    headers: { 'x-test-uid': USER_A },
    body: { host_player_id: hostPlayer.body.id, status: 'submit' }
  });
  assert.equal(hostPatch.statusCode, 200);
  assert.equal(hostPatch.body.status, 'submit');
});
