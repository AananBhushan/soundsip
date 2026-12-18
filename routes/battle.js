'use strict';

// ---------- Song Battle (authenticated & ownership-enforced CRUD) ----------

function sanitizeRoomRow(room) {
  if (!room || typeof room !== 'object') return room;
  if (!room.config || typeof room.config !== 'object') return room;
  const cleanConfig = Object.assign({}, room.config);
  delete cleanConfig._host_uid;
  return Object.assign({}, room, { config: cleanConfig });
}

function allowlistBattleFields(body, allowedKeys) {
  const out = {};
  const src = body && typeof body === 'object' ? body : {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  return out;
}

function registerBattleRoutes(app, deps) {
  const {
    requireSupabase,
    supabaseGet,
    supabaseReq,
    storageUrl,
    uuidOrNull,
    requireAuthedActor
  } = deps;

  async function requireActor(req, res) {
    if (typeof requireAuthedActor !== 'function') {
      res.status(503).json({ error: 'Authentication handler unavailable.' });
      return null;
    }
    return requireAuthedActor(req, res);
  }

  async function fetchRoom(code) {
    const rows = await supabaseGet(
      'battle_rooms?select=*&id=eq.' + encodeURIComponent(code) + '&limit=1'
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function fetchPlayer(playerId) {
    const rows = await supabaseGet(
      'battle_players?select=*&id=eq.' + encodeURIComponent(playerId) + '&limit=1'
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function isUserHostOfRoom(room, actor) {
    if (!room || !actor) return false;
    if (room.config && room.config._host_uid) {
      return room.config._host_uid === actor;
    }
    if (room.host_player_id) {
      const hp = await fetchPlayer(room.host_player_id);
      return Boolean(hp && hp.room_id === room.id && hp.user_id === actor);
    }
    return false;
  }

  async function isUserMemberOfRoom(code, actor) {
    if (!code || !actor) return false;
    const rows = await supabaseGet(
      'battle_players?select=id&room_id=eq.' + encodeURIComponent(code) +
      '&user_id=eq.' + encodeURIComponent(actor) + '&limit=1'
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  function battleStorageUrl(bucket, path) {
    if (!path) return '';
    return storageUrl(bucket, path);
  }

  function battleMapSong(s) {
    if (!s) return null;
    return {
      id: s.id,
      title: s.title,
      artist: s.artist,
      album: s.album || '',
      duration: s.duration || 0,
      file: battleStorageUrl('songs', s.file_path),
      cover: s.cover_path
        ? battleStorageUrl('covers', s.cover_path)
        : battleStorageUrl('covers', 'placeholder.svg')
    };
  }

  async function fetchBattleSubmissions(code, round) {
    const path = 'battle_submissions?select=*,song:songs(*),player:battle_players(id,nickname,color)' +
      '&room_id=eq.' + encodeURIComponent(code) +
      '&round=eq.' + encodeURIComponent(round) +
      '&order=created_at.asc,id.asc';
    const rows = await supabaseGet(path);
    return (rows || []).map((sub) => {
      let song = sub.song_snapshot ? sub.song_snapshot : null;
      if (!song && sub.song) song = battleMapSong(sub.song);
      return Object.assign({}, sub, { song });
    });
  }

  app.post('/api/battle/rooms', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const { id, config, host_player_id } = req.body || {};
      const code = String(id || '').toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code)) {
        return res.status(400).json({ error: 'Room code must be 6 characters (A-Z, 0-9).' });
      }
      const roomConfig = config && typeof config === 'object' ? Object.assign({}, config) : {};
      roomConfig._host_uid = actor;
      const ins = await supabaseReq('POST', 'battle_rooms?select=*', {
        id: code,
        status: 'lobby',
        current_round: 1,
        config: roomConfig,
        host_player_id: host_player_id || null
      }, { prefer: 'return=representation' });
      if (!ins.ok) {
        return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not create room.' });
      }
      const row = Array.isArray(ins.body) ? ins.body[0] : ins.body || {};
      res.json(sanitizeRoomRow(row));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const room = await fetchRoom(req.params.code);
      res.json(room ? sanitizeRoomRow(room) : null);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const room = await fetchRoom(code);
      if (!room) return res.status(404).json({ error: 'Battle room not found.' });
      const isHost = await isUserHostOfRoom(room, actor);
      if (!isHost) {
        return res.status(403).json({ error: 'Only the room host can update room settings or state.' });
      }

      const patch = allowlistBattleFields(req.body, ['status', 'current_round', 'config', 'host_player_id']);
      if (patch.status !== undefined) patch.status = String(patch.status).slice(0, 32);
      if (patch.current_round !== undefined) {
        const rNum = Number(patch.current_round);
        if (!Number.isInteger(rNum) || rNum < 1 || rNum > 50) {
          return res.status(400).json({ error: 'Invalid current_round.' });
        }
        patch.current_round = rNum;
      }
      if (patch.config !== undefined) {
        if (!patch.config || typeof patch.config !== 'object') {
          return res.status(400).json({ error: 'config must be an object.' });
        }
        patch.config = Object.assign({}, patch.config, { _host_uid: actor });
      }
      if (patch.host_player_id !== undefined) {
        if (patch.host_player_id === null) {
          patch.host_player_id = null;
        } else {
          const hp = await fetchPlayer(patch.host_player_id);
          if (!hp || hp.room_id !== code) {
            return res.status(400).json({ error: 'Invalid host_player_id for this room.' });
          }
        }
      }
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update.' });
      }

      const upd = await supabaseReq('PATCH', 'battle_rooms?id=eq.' + encodeURIComponent(code), patch, {
        prefer: 'return=representation'
      });
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update room.' });
      }
      const row = Array.isArray(upd.body) ? upd.body[0] : upd.body || {};
      res.json(sanitizeRoomRow(row));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const room = await fetchRoom(code);
      if (!room) return res.json({ ok: true });
      const isHost = await isUserHostOfRoom(room, actor);
      if (!isHost) {
        return res.status(403).json({ error: 'Only the room host can delete this room.' });
      }
      await supabaseReq('DELETE', 'battle_rooms?id=eq.' + encodeURIComponent(code));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/battle/rooms/:code/players', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const room = await fetchRoom(code);
      if (!room) return res.status(404).json({ error: 'Room not found.' });
      const { nickname, role, color } = req.body || {};
      if (!nickname || !role) {
        return res.status(400).json({ error: 'nickname and role are required.' });
      }
      const normalizedRole = String(role).trim().toLowerCase();
      if (!['host', 'contestant', 'audience', 'player'].includes(normalizedRole)) {
        return res.status(400).json({ error: 'Invalid player role.' });
      }
      if (normalizedRole === 'host') {
        const isHost = await isUserHostOfRoom(room, actor);
        if (!isHost) {
          return res.status(403).json({ error: 'Only the room creator can join as host.' });
        }
      }
      const ins = await supabaseReq('POST', 'battle_players?select=*', {
        room_id: code,
        nickname: String(nickname).trim().slice(0, 40),
        role: normalizedRole,
        color: color || null,
        user_id: uuidOrNull ? uuidOrNull(actor) : actor
      }, { prefer: 'return=representation' });
      if (!ins.ok) {
        if (ins.status === 409) {
          return res.status(409).json({ error: 'That nickname is already taken in this room.' });
        }
        return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not join room.' });
      }
      res.json(Array.isArray(ins.body) ? ins.body[0] : ins.body || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/rooms/:code/players', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const rows = await supabaseGet(
        'battle_players?select=*&room_id=eq.' + encodeURIComponent(req.params.code) + '&order=created_at.asc'
      );
      res.json(rows || []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/players/:id', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      res.json(await fetchPlayer(req.params.id));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/battle/players/:id', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const player = await fetchPlayer(req.params.id);
      if (!player) return res.status(404).json({ error: 'Player not found.' });
      const room = await fetchRoom(player.room_id);
      const isSelf = player.user_id && player.user_id === actor;
      const isHost = await isUserHostOfRoom(room, actor);
      if (!isSelf && !isHost) {
        return res.status(403).json({ error: 'Not allowed to update another player.' });
      }
      const patch = allowlistBattleFields(req.body, ['nickname', 'role', 'color', 'last_seen']);
      if (patch.role !== undefined && !isHost) {
        const nextRole = String(patch.role).trim().toLowerCase();
        if (nextRole === 'host') {
          return res.status(403).json({ error: 'Cannot promote player to host.' });
        }
      }
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update.' });
      }
      const upd = await supabaseReq('PATCH', 'battle_players?id=eq.' + encodeURIComponent(req.params.id), patch, {
        prefer: 'return=representation'
      });
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update player.' });
      }
      res.json(Array.isArray(upd.body) ? upd.body[0] : upd.body || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/battle/players/:id', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const player = await fetchPlayer(req.params.id);
      if (!player) return res.json({ ok: true });
      const room = await fetchRoom(player.room_id);
      const isSelf = player.user_id && player.user_id === actor;
      const isHost = await isUserHostOfRoom(room, actor);
      if (!isSelf && !isHost) {
        return res.status(403).json({ error: 'Not allowed to remove another player.' });
      }
      await supabaseReq('DELETE', 'battle_players?id=eq.' + encodeURIComponent(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/library/songs', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 250);
      const offset = Math.max(Number(req.query.offset) || 0, 0);
      const rows = await supabaseGet(
        `songs?select=id,title,artist,album,duration,file_path,cover_path&order=title&limit=${limit}&offset=${offset}`
      );
      res.json((rows || []).map(battleMapSong));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/battle/rooms/:code/submissions', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const { round, player_id, songs } = req.body || {};
      if (!round || !player_id || !Array.isArray(songs) || !songs.length) {
        return res.status(400).json({ error: 'round, player_id and songs are required.' });
      }
      const player = await fetchPlayer(player_id);
      if (!player || player.room_id !== code || player.user_id !== actor) {
        return res.status(403).json({ error: 'Player does not belong to authenticated user in this room.' });
      }
      const rows = songs.slice(0, 10).map((song) => ({
        room_id: code,
        round: Number(round),
        player_id,
        song_id: song.isJioSaavn
          ? null
          : (Number.isFinite(Number(song.id)) ? Number(song.id) : null),
        song_type: song.isJioSaavn ? 'jiosaavn' : 'library',
        song_snapshot: {
          id: song.id,
          title: song.title,
          artist: song.artist,
          album: song.album || '',
          duration: song.duration || 0,
          file: song.file || '',
          cover: song.cover || '',
          isJioSaavn: !!song.isJioSaavn,
          language: song.language || ''
        }
      }));
      const ins = await supabaseReq('POST', 'battle_submissions?select=*', rows, {
        prefer: 'return=representation'
      });
      if (!ins.ok) {
        return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not submit songs.' });
      }
      res.json(Array.isArray(ins.body) ? ins.body : []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/rooms/:code/submissions', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const round = Number(req.query.round);
      if (!round) return res.status(400).json({ error: 'round is required.' });
      res.json(await fetchBattleSubmissions(req.params.code, round));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/battle/rooms/:code/submissions', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const { round, player_id } = req.query;
      if (!round || !player_id) {
        return res.status(400).json({ error: 'round and player_id are required.' });
      }
      const player = await fetchPlayer(player_id);
      if (!player || player.room_id !== code) {
        return res.status(404).json({ error: 'Player not found in this room.' });
      }
      const room = await fetchRoom(code);
      const isHost = await isUserHostOfRoom(room, actor);
      if (player.user_id !== actor && !isHost) {
        return res.status(403).json({ error: 'Not allowed to delete another player\'s submissions.' });
      }
      const del = await supabaseReq('DELETE',
        'battle_submissions?room_id=eq.' + encodeURIComponent(code) +
        '&round=eq.' + encodeURIComponent(round) +
        '&player_id=eq.' + encodeURIComponent(player_id)
      );
      if (!del.ok) {
        return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove submissions.' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/battle/rooms/:code/votes', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const { round, voter_id, submission_id } = req.body || {};
      if (!round || !voter_id || !submission_id) {
        return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
      }
      const voter = await fetchPlayer(voter_id);
      if (!voter || voter.room_id !== code || voter.user_id !== actor) {
        return res.status(403).json({ error: 'Voter does not belong to authenticated user in this room.' });
      }
      const upd = await supabaseReq('POST', 'battle_votes?on_conflict=room_id,round,voter_id,submission_id', {
        room_id: code,
        round: Number(round),
        voter_id,
        submission_id
      }, { prefer: 'resolution=merge-duplicates,return=minimal' });
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save vote.' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/battle/rooms/:code/votes', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const { round, voter_id, submission_id } = req.query;
      if (!round || !voter_id || !submission_id) {
        return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
      }
      const voter = await fetchPlayer(voter_id);
      if (!voter || voter.room_id !== code || voter.user_id !== actor) {
        return res.status(403).json({ error: 'Voter does not belong to authenticated user in this room.' });
      }
      const del = await supabaseReq('DELETE',
        'battle_votes?room_id=eq.' + encodeURIComponent(code) +
        '&round=eq.' + encodeURIComponent(round) +
        '&voter_id=eq.' + encodeURIComponent(voter_id) +
        '&submission_id=eq.' + encodeURIComponent(submission_id)
      );
      if (!del.ok) {
        return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove vote.' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/rooms/:code/votes', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const round = Number(req.query.round);
      if (!round) return res.status(400).json({ error: 'round is required.' });
      const rows = await supabaseGet(
        'battle_votes?select=*&room_id=eq.' + encodeURIComponent(req.params.code) +
        '&round=eq.' + encodeURIComponent(round) + '&order=created_at.asc'
      );
      res.json(rows || []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Upsert a crowd/AI result (single row per room+round).
  app.put('/api/battle/results', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const { room_id, round } = req.body || {};
      if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
      const room = await fetchRoom(room_id);
      if (!room) return res.status(404).json({ error: 'Battle room not found.' });
      const isHost = await isUserHostOfRoom(room, actor);
      const isMember = isHost || (await isUserMemberOfRoom(room_id, actor));
      if (!isMember) {
        return res.status(403).json({ error: 'Only room participants can record battle results.' });
      }
      const row = allowlistBattleFields(req.body, [
        'room_id',
        'round',
        'crowd_winner_submission_id',
        'crowd_tally',
        'ai_winner_submission_id',
        'ai_scores',
        'ai_reasoning'
      ]);
      const upd = await supabaseReq('POST', 'battle_results?on_conflict=room_id,round', row, {
        prefer: 'resolution=merge-duplicates,return=minimal'
      });
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save result.' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Patch the AI verdict onto an existing result row.
  app.patch('/api/battle/results', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const { room_id, round } = req.body || {};
      if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
      const room = await fetchRoom(room_id);
      if (!room) return res.status(404).json({ error: 'Battle room not found.' });
      const isHost = await isUserHostOfRoom(room, actor);
      const isMember = isHost || (await isUserMemberOfRoom(room_id, actor));
      if (!isMember) {
        return res.status(403).json({ error: 'Only room participants can update battle results.' });
      }
      const patch = allowlistBattleFields(req.body, [
        'crowd_winner_submission_id',
        'crowd_tally',
        'ai_winner_submission_id',
        'ai_scores',
        'ai_reasoning'
      ]);
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'No valid result fields provided.' });
      }
      const upd = await supabaseReq('PATCH',
        'battle_results?room_id=eq.' + encodeURIComponent(room_id) + '&round=eq.' + encodeURIComponent(round),
        patch, { prefer: 'return=representation' }
      );
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update result.' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/results', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const roomId = req.query.room_id;
      if (!roomId) return res.status(400).json({ error: 'room_id is required.' });
      const filter = 'room_id=eq.' + encodeURIComponent(roomId);
      const round = Number(req.query.round);
      if (round) {
        const rows = await supabaseGet('battle_results?select=*&' + filter + '&round=eq.' + encodeURIComponent(round) + '&limit=1');
        return res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
      }
      const rows = await supabaseGet('battle_results?select=*&' + filter + '&order=round.asc');
      res.json(rows || []);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Play again: wipe results, votes and submissions for a room.
  app.post('/api/battle/rooms/:code/reset', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const actor = await requireActor(req, res);
      if (!actor) return;
      const code = req.params.code;
      const room = await fetchRoom(code);
      if (!room) return res.status(404).json({ error: 'Battle room not found.' });
      const isHost = await isUserHostOfRoom(room, actor);
      if (!isHost) {
        return res.status(403).json({ error: 'Only the room host can reset the battle room.' });
      }
      for (const table of ['battle_results', 'battle_votes', 'battle_submissions']) {
        await supabaseReq('DELETE', table + '?room_id=eq.' + encodeURIComponent(code));
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { registerBattleRoutes, sanitizeRoomRow, allowlistBattleFields };
