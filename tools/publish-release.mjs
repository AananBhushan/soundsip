#!/usr/bin/env node
import 'dotenv/config';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { signManifest } = require('../releases');

if (process.argv.includes('--keygen')) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  console.log('=== PUBLIC KEY (embed in Android/Desktop) ===\n' + publicKey);
  console.log('=== PRIVATE KEY (keep in CI / RELEASE_SIGNING_PRIVATE_KEY) ===\n' + privateKey);
  process.exit(0);
}

function argVal(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const serverUrl = (process.env.SOUNDSIP_BACKEND_URL || 'https://soundsip-server.onrender.com').replace(/\/+$/, '');
const adminKey = process.env.ADMIN_API_KEY || '';
const platform = argVal('platform', 'android');
const channel = argVal('channel', 'stable');
const version = argVal('version');
const versionCode = Number(argVal('version-code', '0')) || 0;
const downloadUrl = argVal('url');
const sha256 = argVal('sha256');
const sizeBytes = Number(argVal('size', '0')) || 0;
const releaseNotes = argVal('notes', '');
const mandatory = process.argv.includes('--mandatory');

if (!version || !downloadUrl) {
  console.error('Usage: node tools/publish-release.mjs --platform android --version 1.2.0 --version-code 24 --url <github-release-url> --sha256 <hex> --size <bytes> [--notes "..."] [--mandatory]');
  process.exit(1);
}

const manifest = { platform, channel, version, versionCode, downloadUrl, sha256, sizeBytes };
const signature = process.env.RELEASE_SIGNING_PRIVATE_KEY
  ? signManifest(manifest, process.env.RELEASE_SIGNING_PRIVATE_KEY)
  : '';

const res = await fetch(`${serverUrl}/api/releases`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(adminKey ? { 'x-admin-key': adminKey } : {})
  },
  body: JSON.stringify({ ...manifest, mandatory, releaseNotes, signature })
});

const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error('Publish failed:', res.status, data);
  process.exit(1);
}
console.log('Published release:', data);
