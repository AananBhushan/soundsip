'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  serializeBondSession,
  hydrateBondSession,
  verifyBondMembership,
  createBondManager
} = require('../bond');

test('verifyBondMembership rejects non-members and enforces authUserId when bound', async () => {
  const session = {
    code: 'ABC123',
    hostId: 'host-1',
    members: new Map([
      ['host-1', { id: 'host-1', name: 'Host', isHost: true, authUserId: 'uid-host' }],
      ['guest-1', { id: 'guest-1', name: 'Guest', isHost: false, authUserId: null }]
    ])
  };

  const missing = await verifyBondMembership(session, '', {}, async () => null);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 400);

  const outsider = await verifyBondMembership(session, 'intruder', {}, async () => null);
  assert.equal(outsider.ok, false);
  assert.equal(outsider.status, 403);

  const hijackHost = await verifyBondMembership(session, 'host-1', {}, async () => ({ id: 'other-uid' }));
  assert.equal(hijackHost.ok, false);
  assert.equal(hijackHost.status, 401);

  const validHost = await verifyBondMembership(session, 'host-1', {}, async () => ({ id: 'uid-host' }));
  assert.equal(validHost.ok, true);
  assert.equal(validHost.memberId, 'host-1');

  const validGuest = await verifyBondMembership(session, 'guest-1', {}, async () => null);
  assert.equal(validGuest.ok, true);
});

test('hydrateBondSession and serializeBondSession round-trip session state cleanly', () => {
  const now = Date.now();
  const row = {
    code: 'xyz789',
    host_id: 'h1',
    host_name: 'Aanan',
    guest_controls: false,
    now_playing: { id: 's1', title: 'Track' },
    is_playing: true,
    position_ms: 42000,
    queue: [{ uid: 'q1', song: { id: 's2' } }],
    members: [{ id: 'h1', name: 'Aanan', isHost: true, joinedAt: now, authUserId: 'u1' }],
    updated_at: new Date(now).toISOString()
  };

  const session = hydrateBondSession(row);
  assert.equal(session.code, 'XYZ789');
  assert.equal(session.guestControls, false);
  assert.equal(session.members.get('h1').authUserId, 'u1');

  const serialized = serializeBondSession(session);
  assert.equal(serialized.code, 'XYZ789');
  assert.equal(serialized.members.length, 1);
  assert.equal(serialized.members[0].authUserId, undefined);
});

test('createBondManager restores sessions from persistence store on cache miss', async () => {
  const now = Date.now();
  const manager = createBondManager({
    hasSupabase: () => true,
    supabaseGet: async () => [
      {
        code: 'REST01',
        host_id: 'h1',
        host_name: 'Host',
        guest_controls: true,
        queue: [],
        members: [{ id: 'h1', name: 'Host', isHost: true, joinedAt: now }],
        updated_at: new Date(now).toISOString()
      }
    ],
    supabaseReq: async () => ({ ok: true }),
    isMissingDbObject: () => false,
    getAuthedUser: async () => null
  });

  const loaded = await manager.getSession('rest01');
  assert.ok(loaded);
  assert.equal(loaded.code, 'REST01');
  assert.equal(loaded.hostId, 'h1');
});
