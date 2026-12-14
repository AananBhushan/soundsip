'use strict';
/*
  novelty.js — stops the home feed from showing the same songs again and again.

  Problems this addresses (all verified in server.js):
    1. Nothing remembered what had already been SHOWN to a user, so an unchanged taste profile
       produced the identical ranking on every open (the ranking is deterministic).
    2. Home rails were built independently, so one song could appear in several rails at once.
    3. "Trending now" was the same global top-16 by playCount for everybody, every time.

  Pure JS, no I/O. In-memory (resets on restart, like the other server caches).
*/

const DAY_MS = 24 * 3600 * 1000;
// A song shown once in the last 12 h is moved behind unseen songs on the next feed build.
const DEFAULT_STALE_AFTER = 1;
const DEFAULT_WINDOW_MS = 12 * 3600 * 1000;

class ImpressionStore {
  constructor({ ttlMs = 7 * DAY_MS, maxPerUser = 1500, maxUsers = 2000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxPerUser = maxPerUser;
    this.maxUsers = maxUsers;
    this.users = new Map(); // uid -> Map<songId, number[] timestamps (newest last)>
  }

  record(uid, ids, now = Date.now()) {
    if (!uid || !ids || !ids.length) return;
    let m = this.users.get(uid);
    if (!m) {
      if (this.users.size >= this.maxUsers) this.users.delete(this.users.keys().next().value);
      m = new Map();
      this.users.set(uid, m);
    } else {
      this.users.delete(uid); this.users.set(uid, m); // LRU touch
    }
    for (const raw of ids) {
      const id = String(raw);
      const arr = (m.get(id) || []).filter((t) => now - t < this.ttlMs);
      arr.push(now);
      if (arr.length > 20) arr.splice(0, arr.length - 20);
      m.delete(id); m.set(id, arr);
    }
    while (m.size > this.maxPerUser) m.delete(m.keys().next().value);
  }

  getRecentIds(uid, now = Date.now()) {
    const m = this.users.get(uid);
    if (!m) return [];
    const out = [];
    for (const [id, timestamps] of m.entries()) {
      if (Array.isArray(timestamps) && timestamps.some((t) => now - t < this.ttlMs)) {
        out.push(id);
      }
    }
    return out;
  }

  /** How many times this song was shown to the user within windowMs. */
  count(uid, id, windowMs = DAY_MS, now = Date.now()) {
    const m = this.users.get(uid);
    const arr = m && m.get(String(id));
    if (!arr) return 0;
    let n = 0;
    for (const t of arr) if (now - t < windowMs) n++;
    return n;
  }

  clear(uid) { if (uid) this.users.delete(uid); else this.users.clear(); }
}

/**
 * Stable re-order: songs the user has been shown `staleAfter`+ times in the last `windowMs` (default 1 time / 12 h)
 * move behind the ones they have not. Order inside each group is unchanged, so the model's
 * ranking is respected and nothing is dropped.
 */
function freshnessOrder(songs, store, uid, { staleAfter = DEFAULT_STALE_AFTER, windowMs = DEFAULT_WINDOW_MS, now = Date.now() } = {}) {
  if (!store || !uid || !Array.isArray(songs)) return songs || [];
  const fresh = [];
  const stale = [];
  for (const s of songs) {
    (store.count(uid, s && s.id, windowMs, now) >= staleAfter ? stale : fresh).push(s);
  }
  return fresh.concat(stale);
}

/**
 * Walk rails in display order: each song appears in only ONE rail (the first that has it),
 * unseen songs come first inside a rail, rails are capped, and rails left with fewer than
 * `minItems` songs are dropped. Returns new rail objects.
 *
 * @param caps  { railId: maxItems } — a rail may carry extra candidates that get trimmed here
 */
function composeRails(rails, store, uid, { caps = {}, minItems = 5, visible = 8, record = true, now = Date.now(), staleAfter, windowMs } = {}) {
  const used = new Set();
  const out = [];
  const shown = [];
  for (const rail of rails || []) {
    if (!rail || !Array.isArray(rail.items)) continue;
    let items = rail.items.filter((s) => s && s.id != null && !used.has(String(s.id)));
    items = freshnessOrder(items, store, uid, { now, staleAfter, windowMs });
    const cap = caps[rail.id];
    if (cap) items = items.slice(0, cap);
    if (items.length < minItems) continue;
    for (const s of items) used.add(String(s.id));
    for (const s of items.slice(0, visible)) shown.push(String(s.id));
    out.push({ ...rail, items });
  }
  if (record && store && uid) store.record(uid, shown, now);
  return out;
}

module.exports = { ImpressionStore, freshnessOrder, composeRails, DAY_MS, DEFAULT_STALE_AFTER, DEFAULT_WINDOW_MS };
