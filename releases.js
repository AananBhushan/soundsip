'use strict';

const crypto = require('crypto');

function parseSemver(v) {
  const clean = String(v || '').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((n) => parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0] : 0,
    Number.isFinite(parts[1]) ? parts[1] : 0,
    Number.isFinite(parts[2]) ? parts[2] : 0
  ];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isUpdateAvailable(currentVersion, latestVersion, currentCode = 0, latestCode = 0) {
  const curCode = Number(currentCode) || 0;
  const latCode = Number(latestCode) || 0;
  if (curCode > 0 && latCode > 0) return latCode > curCode;
  if (!currentVersion || !latestVersion) return false;
  return compareSemver(latestVersion, currentVersion) > 0;
}

function canonicalManifestPayload({ platform, channel, version, versionCode, downloadUrl, sha256, sizeBytes }) {
  return [
    String(platform || ''),
    String(channel || 'stable'),
    String(version || ''),
    String(Number(versionCode) || 0),
    String(downloadUrl || ''),
    String(sha256 || '').toLowerCase(),
    String(Number(sizeBytes) || 0)
  ].join('|');
}

function signManifest(manifest, privateKeyPem) {
  if (!privateKeyPem) return '';
  const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
  const sig = crypto.sign(null, payload, privateKeyPem);
  return sig.toString('base64');
}

function verifyManifestSignature(manifest, signatureBase64, publicKeyPem) {
  if (!signatureBase64 || !publicKeyPem) return false;
  try {
    const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
    const sig = Buffer.from(String(signatureBase64), 'base64');
    return crypto.verify(null, payload, publicKeyPem, sig);
  } catch {
    return false;
  }
}

function isAllowedReleaseDownloadUrl(rawUrl, allowedHostsEnv = process.env.RELEASE_ALLOWED_HOSTS) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  const allowLocalHttp = process.env.RELEASE_ALLOW_HTTP_LOCALHOST === '1' && process.env.NODE_ENV !== 'production';
  const host = String(u.hostname || '').toLowerCase();
  if (allowLocalHttp && u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return true;
  }
  if (u.protocol !== 'https:' || !host) return false;
  const defaults = [
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'api.github.com'
  ];
  const custom = String(allowedHostsEnv || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowlist = [...defaults, ...custom];
  return allowlist.some((allowed) => host === allowed || (allowed.includes('githubusercontent.com') && host.endsWith('.' + allowed)));
}

function formatDesktopFallback(platform) {
  const version = (process.env.SOUNDSIP_DESKTOP_VERSION || '0.1.0').trim();
  const releaseNotes =
    process.env.SOUNDSIP_DESKTOP_NOTES ||
    'SoundSip Desktop release with instant streaming, Spotify-style navigation, and theme polish.';
  const publishedAt = process.env.SOUNDSIP_DESKTOP_PUBLISHED_AT || '2026-12-06T00:00:00Z';
  const winUrl = (process.env.SOUNDSIP_DESKTOP_WIN_URL || '').trim();
  const winSha = (process.env.SOUNDSIP_DESKTOP_WIN_SHA256 || '').trim();
  const winSize = Number(process.env.SOUNDSIP_DESKTOP_WIN_SIZE || 0) || 0;
  const platforms = {};
  if (winUrl) {
    platforms['windows-x86_64'] = {
      url: winUrl,
      sha256: winSha,
      size_bytes: winSize,
      kind: 'installer'
    };
  }
  return {
    platform: platform || 'windows-x86_64',
    channel: 'stable',
    version,
    versionCode: 0,
    tag: `v${version}`,
    mandatory: false,
    updateAvailable: false,
    published_at: publishedAt,
    publishedAt,
    release_notes: releaseNotes,
    releaseNotes,
    downloadUrl: winUrl,
    sha256: winSha,
    sizeBytes: winSize,
    signature: '',
    platforms
  };
}

function registerReleaseRoutes(app, deps) {
  const { requireSupabase, supabaseGet, supabaseReq, isMissingDbObject, requireAdminKey } = deps;

  app.get('/api/releases/latest', async (req, res) => {
    const platform = String(req.query.platform || 'windows-x86_64').trim().toLowerCase();
    const channel = String(req.query.channel || 'stable').trim().toLowerCase();
    const current = String(req.query.current || '').trim();
    const currentCode = Number(req.query.currentCode || 0) || 0;

    try {
      if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
        const rows = await supabaseGet(
          `releases?select=*&platform=eq.${encodeURIComponent(platform)}&channel=eq.${encodeURIComponent(channel)}&order=published_at.desc,id.desc&limit=1`
        ).catch((err) => {
          if (isMissingDbObject && isMissingDbObject(err)) return null;
          throw err;
        });
        const row = Array.isArray(rows) && rows.length ? rows[0] : null;
        if (row) {
          const updateAvailable = isUpdateAvailable(current, row.version, currentCode, row.version_code);
          const platforms = {};
          if (row.download_url) {
            platforms[platform] = {
              url: row.download_url,
              sha256: row.sha256 || '',
              size_bytes: Number(row.size_bytes) || 0,
              kind: platform === 'android' ? 'apk' : 'installer'
            };
          }
          return res.json({
            platform: row.platform,
            channel: row.channel,
            version: row.version,
            versionCode: Number(row.version_code) || 0,
            tag: `v${row.version}`,
            mandatory: Boolean(row.mandatory),
            updateAvailable,
            releaseNotes: row.release_notes || '',
            release_notes: row.release_notes || '',
            downloadUrl: row.download_url || '',
            sha256: row.sha256 || '',
            sizeBytes: Number(row.size_bytes) || 0,
            signature: row.signature || '',
            publishedAt: row.published_at || row.created_at,
            published_at: row.published_at || row.created_at,
            platforms
          });
        }
      }
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }

    const fb = formatDesktopFallback(platform);
    fb.updateAvailable = isUpdateAvailable(current, fb.version, currentCode, 0);
    return res.json(fb);
  });

  // Backward-compatible alias for Desktop clients
  app.get('/api/desktop/latest', (req, res) => {
    req.query.platform = req.query.platform || 'windows-x86_64';
    req.query.channel = req.query.channel || 'stable';
    const fallback = formatDesktopFallback(req.query.platform);
    if (process.env.SOUNDSIP_DESKTOP_MANIFEST_JSON) {
      try {
        return res.json(JSON.parse(process.env.SOUNDSIP_DESKTOP_MANIFEST_JSON));
      } catch {
        return res.status(500).json({ error: 'Invalid desktop manifest configuration' });
      }
    }
    return res.json(fallback);
  });

  app.post('/api/releases', requireAdminKey(), async (req, res) => {
    try {
      if (!requireSupabase(res)) return;
      const b = req.body || {};
      const platform = String(b.platform || '').trim().toLowerCase();
      const channel = String(b.channel || 'stable').trim().toLowerCase();
      const version = String(b.version || '').trim();
      const downloadUrl = String(b.downloadUrl || b.download_url || '').trim();
      if (!platform || !version || !downloadUrl) {
        return res.status(400).json({ error: 'platform, version, and downloadUrl are required.' });
      }
      if (!isAllowedReleaseDownloadUrl(downloadUrl)) {
        return res.status(400).json({ error: 'downloadUrl must be HTTPS from an allowed release host.' });
      }
      const row = {
        platform,
        channel,
        version,
        version_code: Number(b.versionCode ?? b.version_code) || 0,
        mandatory: Boolean(b.mandatory),
        release_notes: String(b.releaseNotes || b.release_notes || ''),
        download_url: downloadUrl,
        sha256: String(b.sha256 || '').trim().toLowerCase(),
        size_bytes: Number(b.sizeBytes ?? b.size_bytes) || 0,
        signature: String(b.signature || '').trim(),
        published_at: b.publishedAt || new Date().toISOString()
      };
      if (!row.signature && process.env.RELEASE_SIGNING_PRIVATE_KEY) {
        row.signature = signManifest(
          {
            platform: row.platform,
            channel: row.channel,
            version: row.version,
            versionCode: row.version_code,
            downloadUrl: row.download_url,
            sha256: row.sha256,
            sizeBytes: row.size_bytes
          },
          process.env.RELEASE_SIGNING_PRIVATE_KEY
        );
      }
      const up = await supabaseReq(
        'POST',
        'releases?on_conflict=platform,channel,version',
        row,
        { prefer: 'resolution=merge-duplicates,return=representation' }
      );
      if (!up.ok) {
        return res.status(up.status || 500).json({ error: (up.body && up.body.message) || 'Could not publish release' });
      }
      return res.json({ ok: true, release: Array.isArray(up.body) ? up.body[0] : up.body });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
}

module.exports = {
  parseSemver,
  compareSemver,
  isUpdateAvailable,
  canonicalManifestPayload,
  signManifest,
  verifyManifestSignature,
  isAllowedReleaseDownloadUrl,
  registerReleaseRoutes
};
