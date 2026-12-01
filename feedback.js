'use strict';
/*
  feedback.js — one place that decides what a playback event MEANS.

  Why this exists: the app logs a `play` after ~25 s of playback, a `skip` only for
  very early taps (in real data: every logged skip was < 5% of the song, max 11 s)
  and a fixed-threshold `complete` at 80%. Treating every skip as a strong negative
  punished songs the user merely tapped past, while real "listened a while, then
  left" rejections were never recorded at all.

  Labels
    positive : complete, repeat, download, queue, long listens
    negative : dislike, skips after the user actually heard something,
               plays that were abandoned early (needs `ended_by` + final listened_ms)
    tap      : skip of < 5% of the song or < 5 s. Song-level weight 0 (accidental taps,
               channel surfing, testing) but still counted for skip-burst / rail stats.
*/

const TAP_RATIO = 0.05;
const TAP_MS = 5000;
const NEGATIVE_ENDS = new Set(['skip', 'next', 'stop', 'abandon']);
// Song-level weight of a tap-skip. 0 = ignore. Set FEEDBACK_TAP_WEIGHT=-0.15 (range -0.5..0)
// if you want instant skips to count as a weak "not now" instead of being ignored.
const TAP_WEIGHT = Math.max(-0.5, Math.min(0, Number(process.env.FEEDBACK_TAP_WEIGHT) || 0));

function ratioOf(ev) {
  const listened = Number(ev && ev.listened_ms) || 0;
  const duration = Number(ev && ev.duration_ms) || 0;
  if (duration <= 0) return null;
  return Math.max(0, Math.min(1.2, listened / duration));
}

/**
 * @returns {{weight:number, halfLifeDays:number, kind:string, tap:boolean}}
 *   weight is the undecayed taste delta; callers apply exp(-ageDays / halfLifeDays).
 */
function classifyEvent(ev) {
  const type = String((ev && ev.event_type) || '').toLowerCase();
  const listened = Number(ev && ev.listened_ms) || 0;
  const r = ratioOf(ev);

  switch (type) {
    case 'complete': return { weight: 1.4, halfLifeDays: 21, kind: 'positive', tap: false };
    case 'repeat':   return { weight: 1.2, halfLifeDays: 21, kind: 'positive', tap: false };
    case 'download': return { weight: 1.6, halfLifeDays: 30, kind: 'positive', tap: false };
    case 'queue':    return { weight: 0.85, halfLifeDays: 14, kind: 'positive', tap: false };
    case 'dislike':  return { weight: -1.8, halfLifeDays: 30, kind: 'negative', tap: false };

    case 'skip': {
      const isTap = listened < TAP_MS || (r !== null && r < TAP_RATIO);
      if (isTap) return { weight: TAP_WEIGHT, halfLifeDays: 10, kind: 'tap', tap: true };
      let w;
      if (r === null) w = -0.4;                         // heard >5 s, duration unknown
      else if (r < 0.3) w = -(0.35 + 0.65 * ((0.3 - r) / 0.25)); // -1.0 at 5% … -0.35 at 30%
      else if (r < 0.8) w = -0.15;                      // heard most of it, moved on
      else w = 0;                                       // effectively finished
      return { weight: w, halfLifeDays: 10, kind: w < 0 ? 'negative' : 'neutral', tap: false };
    }

    case 'play': {
      const ended = String((ev && ev.ended_by) || '').toLowerCase();
      if (ended === 'complete') {
        // the `complete` event already carries the positive signal; avoid double counting
        return { weight: 0, halfLifeDays: 14, kind: 'neutral', tap: false };
      }
      if (NEGATIVE_ENDS.has(ended) && r !== null) {
        let w;
        if (r < 0.3) w = -0.5;
        else if (r < 0.6) w = -0.25;
        else if (r < 0.8) w = -0.05;
        else w = 0.2;
        return { weight: w, halfLifeDays: 14, kind: w < 0 ? 'negative' : 'neutral', tap: false };
      }
      // legacy / not-yet-finalised play: reached the ~25 s stream mark => mild positive
      const ratio = r === null ? 0.45 : Math.min(1, Math.max(0.25, r));
      return { weight: 0.35 + 0.35 * ratio, halfLifeDays: 14, kind: 'positive', tap: false };
    }

    default:
      return { weight: 0, halfLifeDays: 14, kind: 'neutral', tap: false };
  }
}

/** 0..1 "how positive is this event" for the session model (replaces the flat table). */
function positiveStrength(ev) {
  const type = String((ev && ev.event_type) || '').toLowerCase();
  if (type === 'complete' || type === 'repeat' || type === 'queue' || type === 'download') return 1.0;
  if (type !== 'play') return 0;
  const c = classifyEvent(ev);
  if (c.weight < 0) return 0;
  const ended = String((ev && ev.ended_by) || '').toLowerCase();
  if (NEGATIVE_ENDS.has(ended)) return 0.25;
  return 0.55;
}

module.exports = { classifyEvent, positiveStrength, ratioOf, TAP_RATIO, TAP_MS };
