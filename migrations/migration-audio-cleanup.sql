-- ============================================================
-- SoundSip Track 4: Audio Embeddings Cleanup
-- Removes non-canonical duplicates from jiosaavn_audio_embeddings so
-- match_jiosaavn_audio() never crowds results with duplicate copies.
-- Safe to re-run. Run after migration-audio-embeddings.sql & migration-dedup-canonical.sql.
-- ============================================================

-- 1. Remove embeddings belonging to songs marked non-canonical (is_canonical = false)
DELETE FROM public.jiosaavn_audio_embeddings a
USING public.jiosaavn_catalog_cache c
WHERE a.song_id = c.song_id
  AND c.is_canonical = false;

-- 2. Remove exact/near-identical duplicate audio vectors keeping highest-play_count canonical song_id
WITH ranked_vecs AS (
  SELECT
    a.song_id,
    ROW_NUMBER() OVER (
      PARTITION BY md5(a.audio_embedding::text)
      ORDER BY
        COALESCE(c.play_count, 0) DESC,
        a.updated_at DESC,
        a.song_id ASC
    ) AS rn
  FROM public.jiosaavn_audio_embeddings a
  LEFT JOIN public.jiosaavn_catalog_cache c ON c.song_id = a.song_id
)
DELETE FROM public.jiosaavn_audio_embeddings a
USING ranked_vecs r
WHERE a.song_id = r.song_id
  AND r.rn > 1;
