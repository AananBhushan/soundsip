'use strict';

// ---------- Song Battle (anonymous, service-key CRUD) ----------

function registerBattleRoutes(app, deps) {
  const { requireSupabase, supabaseGet, supabaseReq, storageUrl, uuidOrNull } = deps;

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
      const { id, config, host_player_id } = req.body || {};
      const code = String(id || '').toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(code)) {
        return res.status(400).json({ error: 'Room code must be 6 characters (A-Z, 0-9).' });
      }
      const ins = await supabaseReq('POST', 'battle_rooms?select=*', {
        id: code,
        status: 'lobby',
        current_round: 1,
        config: config || {},
        host_player_id: host_player_id || null
      }, { prefer: 'return=representation' });
      if (!ins.ok) {
        return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not create room.' });
      }
      res.json(Array.isArray(ins.body) ? ins.body[0] : ins.body || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const rows = await supabaseGet(
        'battle_rooms?select=*&id=eq.' + encodeURIComponent(req.params.code) + '&limit=1'
      );
      res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const patch = req.body || {};
      if (typeof patch.status === 'string') patch.status = patch.status;
      if (typeof patch.current_round === 'number') patch.current_round = patch.current_round;
      if (patch.host_player_id !== undefined) patch.host_player_id = patch.host_player_id || null;
      const upd = await supabaseReq('PATCH', 'battle_rooms?id=eq.' + encodeURIComponent(req.params.code), patch, {
        prefer: 'return=representation'
      });
      if (!upd.ok) {
        return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update room.' });
      }
      res.json(Array.isArray(upd.body) ? upd.body[0] : upd.body || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/battle/rooms/:code', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      await supabaseReq('DELETE', 'battle_rooms?id=eq.' + encodeURIComponent(req.params.code));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/battle/rooms/:code/players', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const { nickname, role, color, user_id } = req.body || {};
      if (!nickname || !role) {
        return res.status(400).json({ error: 'nickname and role are required.' });
      }
      const ins = await supabaseReq('POST', 'battle_players?select=*', {
        room_id: req.params.code,
        nickname,
        role,
        color: color || null,
        user_id: uuidOrNull(user_id)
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
      const rows = await supabaseGet(
        'battle_players?select=*&id=eq.' + encodeURIComponent(req.params.id) + '&limit=1'
      );
      res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/battle/players/:id', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const patch = req.body || {};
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
      await supabaseReq('DELETE', 'battle_players?id=eq.' + encodeURIComponent(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/battle/library/songs', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const rows = await supabaseGet('songs?select=*&order=title');
      res.json((rows || []).map(battleMapSong));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/battle/rooms/:code/submissions', async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const { round, player_id, songs } = req.body || {};
      if (!round || !player_id || !Array.isArray(songs) || !songs.length) {
        return res.status(400).json({ error: 'round, player_id and songs are required.' });
      }
      const rows = songs.map((song) => ({
        room_id: req.params.code,
        round,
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
      const { round, player_id } = req.query;
      if (!round || !player_id) {
        return res.status(400).json({ error: 'round and player_id are required.' });
      }
      const del = await supabaseReq('DELETE',
        'battle_submissions?room_id=eq.' + encodeURIComponent(req.params.code) +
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
      const { round, voter_id, submission_id } = req.body || {};
      if (!round || !voter_id || !submission_id) {
        return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
      }
      const upd = await supabaseReq('POST', 'battle_votes?on_conflict=room_id,round,voter_id,submission_id', {
        room_id: req.params.code,
        round,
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
      const { round, voter_id, submission_id } = req.query;
      if (!round || !voter_id || !submission_id) {
        return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
      }
      const del = await supabaseReq('DELETE',
        'battle_votes?room_id=eq.' + encodeURIComponent(req.params.code) +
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
      const { room_id, round } = req.body || {};
      if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
      const upd = await supabaseReq('POST', 'battle_results?on_conflict=room_id,round', req.body, {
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
      const { room_id, round } = req.body || {};
      if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
      const patch = Object.assign({}, req.body);
      delete patch.room_id;
      delete patch.round;
      if (patch.crowd_winner_submission_id === undefined) delete patch.crowd_winner_submission_id;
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
      const code = req.params.code;
      for (const table of ['battle_results', 'battle_votes', 'battle_submissions']) {
        await supabaseReq('DELETE', table + '?room_id=eq.' + encodeURIComponent(code));
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { registerBattleRoutes };
