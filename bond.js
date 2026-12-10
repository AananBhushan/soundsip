'use strict';

const BOND_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

function serializeBondSession(session) {
  return {
    code: session.code,
    hostId: session.hostId,
    hostName: session.hostName,
    guestControls: session.guestControls,
    nowPlaying: session.nowPlaying || null,
    isPlaying: Boolean(session.isPlaying),
    positionMs: Number(session.positionMs) || 0,
    updatedAt: session.updatedAt,
    serverTime: Date.now(),
    queue: session.queue || [],
    members: Array.from(session.members.values()).map((m) => ({
      id: m.id,
      name: m.name,
      isHost: Boolean(m.isHost),
      joinedAt: m.joinedAt
    }))
  };
}

function hydrateBondSession(row) {
  if (!row || !row.code) return null;
  const members = new Map();
  for (const m of Array.isArray(row.members) ? row.members : []) {
    if (m && m.id) {
      members.set(String(m.id), {
        id: String(m.id),
        name: String(m.name || 'Listener'),
        isHost: Boolean(m.isHost),
        joinedAt: Number(m.joinedAt) || Date.now(),
        authUserId: m.authUserId || null
      });
    }
  }
  return {
    code: String(row.code).toUpperCase(),
    hostId: String(row.host_id || ''),
    hostName: String(row.host_name || 'Host'),
    guestControls: row.guest_controls !== false,
    nowPlaying: row.now_playing || null,
    isPlaying: Boolean(row.is_playing),
    positionMs: Number(row.position_ms) || 0,
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
    queue: Array.isArray(row.queue) ? row.queue : [],
    members,
    clients: new Set()
  };
}

/**
 * Verify that `memberId` belongs to `session.members`, and if that member was
 * bound to a verified Supabase `authUserId`, require a matching authenticated user.
 */
async function verifyBondMembership(session, memberId, req, getAuthedUserFn) {
  const id = String(memberId || '').trim();
  if (!id) {
    return { ok: false, status: 400, error: 'memberId is required' };
  }
  const member = session.members.get(id);
  if (!member) {
    return { ok: false, status: 403, error: 'You are not a member of this Bond session' };
  }
  if (member.authUserId && typeof getAuthedUserFn === 'function') {
    const authed = await getAuthedUserFn(req);
    if (!authed || authed.id !== member.authUserId) {
      return { ok: false, status: 401, error: 'Authentication mismatch for Bond member' };
    }
  }
  return { ok: true, memberId: id, member };
}

function createBondManager({
  supabaseGet,
  supabaseReq,
  hasSupabase,
  isMissingDbObject,
  getAuthedUser,
  ttlMs = DEFAULT_TTL_MS
}) {
  const sessions = new Map();
  let persistenceDisabled = false;

  function generateCode() {
    for (let attempt = 0; attempt < 16; attempt++) {
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += BOND_CODE_CHARS[Math.floor(Math.random() * BOND_CODE_CHARS.length)];
      }
      if (!sessions.has(code)) return code;
    }
    return Math.random().toString(36).slice(2, 8).toUpperCase();
  }

  async function persistSession(session) {
    if (persistenceDisabled || !hasSupabase || !hasSupabase()) return;
    try {
      const members = Array.from(session.members.values()).map((m) => ({
        id: m.id,
        name: m.name,
        isHost: Boolean(m.isHost),
        joinedAt: m.joinedAt,
        authUserId: m.authUserId || null
      }));
      const res = await supabaseReq(
        'POST',
        'bond_sessions?on_conflict=code',
        {
          code: session.code,
          host_id: session.hostId,
          host_name: session.hostName,
          guest_controls: session.guestControls,
          now_playing: session.nowPlaying || null,
          is_playing: Boolean(session.isPlaying),
          position_ms: Number(session.positionMs) || 0,
          queue: session.queue || [],
          members,
          updated_at: new Date(session.updatedAt || Date.now()).toISOString()
        },
        { prefer: 'resolution=merge-duplicates,return=minimal' }
      );
      if (res && !res.ok && isMissingDbObject && isMissingDbObject(res)) {
        persistenceDisabled = true;
      }
    } catch (err) {
      if (isMissingDbObject && isMissingDbObject(err)) persistenceDisabled = true;
    }
  }

  async function deletePersistedSession(code) {
    if (persistenceDisabled || !hasSupabase || !hasSupabase()) return;
    try {
      const res = await supabaseReq('DELETE', 'bond_sessions?code=eq.' + encodeURIComponent(code));
      if (res && !res.ok && isMissingDbObject && isMissingDbObject(res)) {
        persistenceDisabled = true;
      }
    } catch (err) {
      if (isMissingDbObject && isMissingDbObject(err)) persistenceDisabled = true;
    }
  }

  async function getSession(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) return null;
    const cached = sessions.get(code);
    if (cached) return cached;
    if (persistenceDisabled || !hasSupabase || !hasSupabase()) return null;
    try {
      const rows = await supabaseGet(
        'bond_sessions?select=*&code=eq.' + encodeURIComponent(code) + '&limit=1'
      );
      const row = Array.isArray(rows) && rows.length ? rows[0] : null;
      if (!row) return null;
      const hydrated = hydrateBondSession(row);
      if (!hydrated) return null;
      if (Date.now() - hydrated.updatedAt > ttlMs) {
        void deletePersistedSession(code);
        return null;
      }
      sessions.set(code, hydrated);
      return hydrated;
    } catch (err) {
      if (isMissingDbObject && isMissingDbObject(err)) persistenceDisabled = true;
      return null;
    }
  }

  function broadcast(session, eventName = 'state', payload = null) {
    if (!session || !session.clients || session.clients.size === 0) return;
    const data = JSON.stringify(payload || serializeBondSession(session));
    const msg = `event: ${eventName}\ndata: ${data}\n\n`;
    for (const client of session.clients) {
      try {
        client.write(msg);
      } catch {
        session.clients.delete(client);
      }
    }
  }

  function pruneExpired() {
    const cutoff = Date.now() - ttlMs;
    for (const [code, s] of sessions.entries()) {
      if (s.updatedAt < cutoff && s.clients.size === 0) {
        sessions.delete(code);
        void deletePersistedSession(code);
      }
    }
  }

  function registerRoutes(app) {
    app.post('/api/bond/sessions', async (req, res) => {
      const b = req.body || {};
      const authed = getAuthedUser ? await getAuthedUser(req).catch(() => null) : null;
      const hostId = String(b.memberId || (authed && authed.id) || '').trim();
      const hostName = String(b.memberName || 'Host').trim().slice(0, 40) || 'Host';
      if (!hostId) return res.status(400).json({ error: 'memberId is required' });

      const code = generateCode();
      const now = Date.now();
      const session = {
        code,
        hostId,
        hostName,
        guestControls: b.guestControls !== false,
        nowPlaying: b.nowPlaying || null,
        isPlaying: Boolean(b.isPlaying),
        positionMs: Number(b.positionMs) || 0,
        updatedAt: now,
        queue: Array.isArray(b.queue) ? b.queue : [],
        members: new Map([
          [
            hostId,
            {
              id: hostId,
              name: hostName,
              isHost: true,
              joinedAt: now,
              authUserId: authed && authed.id ? authed.id : null
            }
          ]
        ]),
        clients: new Set()
      };
      sessions.set(code, session);
      void persistSession(session);
      res.json({ session: serializeBondSession(session) });
    });

    app.get('/api/bond/sessions/:code', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });
      res.json({ session: serializeBondSession(session) });
    });

    app.get('/api/bond/sessions/:code/events', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      session.clients.add(res);
      res.write(`event: state\ndata: ${JSON.stringify(serializeBondSession(session))}\n\n`);

      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
      }, 25000);

      req.on('close', () => {
        clearInterval(heartbeat);
        session.clients.delete(res);
      });
    });

    app.post('/api/bond/sessions/:code/join', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });

      const b = req.body || {};
      const authed = getAuthedUser ? await getAuthedUser(req).catch(() => null) : null;
      const memberId = String(b.memberId || (authed && authed.id) || '').trim();
      const memberName = String(b.memberName || 'Listener').trim().slice(0, 40) || 'Listener';
      if (!memberId) return res.status(400).json({ error: 'memberId is required' });

      const existing = session.members.get(memberId);
      if (existing && existing.authUserId && (!authed || authed.id !== existing.authUserId)) {
        return res.status(401).json({ error: 'Cannot hijack authenticated Bond member' });
      }

      const isHost = memberId === session.hostId;
      session.members.set(memberId, {
        id: memberId,
        name: memberName,
        isHost,
        joinedAt: Date.now(),
        authUserId: authed && authed.id ? authed.id : existing ? existing.authUserId : null
      });
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.post('/api/bond/sessions/:code/leave', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.json({ ok: true });

      const memberId = String((req.body && req.body.memberId) || '').trim();
      const check = await verifyBondMembership(session, memberId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      if (check.memberId === session.hostId) {
        broadcast(session, 'ended', { code: session.code, reason: 'Host ended the Bond' });
        for (const c of session.clients) {
          try { c.end(); } catch {}
        }
        session.clients.clear();
        sessions.delete(session.code);
        void deletePersistedSession(session.code);
        return res.json({ ok: true, ended: true });
      }
      session.members.delete(check.memberId);
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ ok: true, ended: false });
    });

    app.delete('/api/bond/sessions/:code/members/:memberId', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const requesterId = String(req.query.requesterId || (req.body && req.body.requesterId) || '').trim();
      const check = await verifyBondMembership(session, requesterId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      if (check.memberId !== session.hostId) {
        return res.status(403).json({ error: 'Only the host can remove members' });
      }

      const targetId = String(req.params.memberId || '').trim();
      if (targetId === session.hostId) {
        return res.status(400).json({ error: 'Host cannot be kicked' });
      }
      session.members.delete(targetId);
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'kicked', { memberId: targetId });
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.patch('/api/bond/sessions/:code/settings', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const b = req.body || {};
      const check = await verifyBondMembership(session, b.requesterId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      if (check.memberId !== session.hostId) {
        return res.status(403).json({ error: 'Only the host can change Bond settings' });
      }

      if (typeof b.guestControls === 'boolean') {
        session.guestControls = b.guestControls;
      }
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.post('/api/bond/sessions/:code/sync', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const b = req.body || {};
      const check = await verifyBondMembership(session, b.memberId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      if (check.memberId !== session.hostId && !session.guestControls) {
        return res.status(403).json({ error: 'Guest playback controls are disabled by host' });
      }

      if (b.nowPlaying !== undefined) session.nowPlaying = b.nowPlaying;
      if (typeof b.isPlaying === 'boolean') session.isPlaying = b.isPlaying;
      if (typeof b.positionMs === 'number' && Number.isFinite(b.positionMs)) {
        session.positionMs = Math.max(0, b.positionMs);
      }
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.post('/api/bond/sessions/:code/queue', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const b = req.body || {};
      const check = await verifyBondMembership(session, b.memberId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const memberName = String(b.memberName || check.member.name || 'Listener').trim().slice(0, 40) || 'Listener';
      if (!b.song || !b.song.id) return res.status(400).json({ error: 'song is required' });

      const item = {
        uid: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        song: b.song,
        addedById: check.memberId,
        addedByName: memberName
      };
      session.queue.push(item);
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.delete('/api/bond/sessions/:code/queue/:uid', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const uid = String(req.params.uid || '').trim();
      const memberId = String(req.query.memberId || (req.body && req.body.memberId) || '').trim();
      const check = await verifyBondMembership(session, memberId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      const idx = session.queue.findIndex((q) => q.uid === uid);
      if (idx === -1) return res.json({ session: serializeBondSession(session) });

      const target = session.queue[idx];
      if (check.memberId !== session.hostId && !session.guestControls && target.addedById !== check.memberId) {
        return res.status(403).json({ error: 'Not allowed to remove this queued track' });
      }
      session.queue.splice(idx, 1);
      session.updatedAt = Date.now();
      void persistSession(session);
      broadcast(session, 'state');
      res.json({ session: serializeBondSession(session) });
    });

    app.post('/api/bond/sessions/:code/queue/reorder', async (req, res) => {
      const session = await getSession(req.params.code);
      if (!session) return res.status(404).json({ error: 'Bond session not found' });

      const b = req.body || {};
      const check = await verifyBondMembership(session, b.memberId, req, getAuthedUser);
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      if (check.memberId !== session.hostId && !session.guestControls) {
        return res.status(403).json({ error: 'Guest queue reordering is disabled by host' });
      }

      const from = Number(b.fromIndex);
      const to = Number(b.toIndex);
      if (
        Number.isInteger(from) && Number.isInteger(to) &&
        from >= 0 && from < session.queue.length &&
        to >= 0 && to < session.queue.length &&
        from !== to
      ) {
        const [moved] = session.queue.splice(from, 1);
        session.queue.splice(to, 0, moved);
        session.updatedAt = Date.now();
        void persistSession(session);
        broadcast(session, 'state');
      }
      res.json({ session: serializeBondSession(session) });
    });
  }

  return {
    sessions,
    getSession,
    pruneExpired,
    registerRoutes
  };
}

module.exports = {
  serializeBondSession,
  hydrateBondSession,
  verifyBondMembership,
  createBondManager
};
