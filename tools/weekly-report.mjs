#!/usr/bin/env node
import 'dotenv/config';

const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const LEARNED_RANKER_MIN_LISTENS = 5000;
const LEARNED_RANKER_MIN_USERS = 25;

if (!SB_URL || !SB_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_KEY in .env');
  process.exit(1);
}

async function sbGet(path) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` }
  });
  if (!res.ok) return null;
  return res.json();
}

async function main() {
  const since7d = new Date(Date.now() - 7 * 24 * 3600000).toISOString();
  const [pbAll, pb7d, searchEv, recImp] = await Promise.all([
    sbGet('playback_events?select=user_id,song_id,event_type,ended_by,listened_ms,duration_ms&order=created_at.desc&limit=10000'),
    sbGet(`playback_events?select=user_id,song_id,event_type,ended_by,listened_ms,duration_ms&created_at=gte.${encodeURIComponent(since7d)}&limit=5000`),
    sbGet(`search_events?select=query,song_id,event_type,created_at&created_at=gte.${encodeURIComponent(since7d)}&limit=3000`),
    sbGet(`rec_impressions?select=user_id,song_id,rail,model_version&created_at=gte.${encodeURIComponent(since7d)}&limit=3000`)
  ]);

  const allEvents = Array.isArray(pbAll) ? pbAll : [];
  const weekEvents = Array.isArray(pb7d) ? pb7d : [];
  const activeUsersAll = new Set(allEvents.map((e) => e.user_id).filter(Boolean));
  const activeUsers7d = new Set(weekEvents.map((e) => e.user_id).filter(Boolean));

  const labeledListens = allEvents.filter((e) =>
    e.ended_by || ['complete', 'skip', 'dislike'].includes(e.event_type)
  ).length;

  let weekComplete = 0;
  let weekSkip30s = 0;
  for (const e of weekEvents) {
    const ratio = (e.duration_ms > 0) ? (e.listened_ms / e.duration_ms) : null;
    if (e.event_type === 'complete' || e.ended_by === 'complete' || (ratio !== null && ratio >= 0.8)) {
      weekComplete += 1;
    } else if (
      (e.event_type === 'skip' || e.ended_by === 'skip') &&
      Number(e.listened_ms || 0) <= 30000
    ) {
      weekSkip30s += 1;
    }
  }

  const sRows = Array.isArray(searchEv) ? searchEv : [];
  const shownQueries = new Set(sRows.filter((r) => r.event_type === 'shown').map((r) => r.query).filter(Boolean));
  const clickedQueries = new Set(sRows.filter((r) => r.event_type === 'clicked' || r.event_type === 'completed').map((r) => r.query).filter(Boolean));

  const impRows = Array.isArray(recImp) ? recImp : [];

  console.log('\n=== SoundSip Weekly Phase 3 Report ===');
  console.table({
    totalPlaybackEventsSampled: allEvents.length,
    labeledListens,
    learnedRankerListenGate: `${labeledListens} / ${LEARNED_RANKER_MIN_LISTENS}`,
    activeUsersAllTime: activeUsersAll.size,
    learnedRankerUserGate: `${activeUsersAll.size} / ${LEARNED_RANKER_MIN_USERS}`,
    learnedRankerUnlocked: labeledListens >= LEARNED_RANKER_MIN_LISTENS && activeUsersAll.size >= LEARNED_RANKER_MIN_USERS,
    activeUsersLast7d: activeUsers7d.size,
    playbackEventsLast7d: weekEvents.length,
    completionRateLast7d: weekEvents.length ? Number((weekComplete / weekEvents.length).toFixed(4)) : 0,
    skipUnder30sRateLast7d: weekEvents.length ? Number((weekSkip30s / weekEvents.length).toFixed(4)) : 0,
    searchQueriesShownLast7d: shownQueries.size,
    searchQueriesClickedLast7d: clickedQueries.size,
    recImpressionsLoggedLast7d: impRows.length
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
