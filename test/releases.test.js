'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  compareSemver,
  isUpdateAvailable,
  signManifest,
  verifyManifestSignature,
  isAllowedReleaseDownloadUrl
} = require('../releases');

test('isAllowedReleaseDownloadUrl allows trusted HTTPS release hosts and rejects others', () => {
  assert.strictEqual(
    isAllowedReleaseDownloadUrl('https://github.com/AananBhushan/soundsip/releases/download/v1.0.0/setup.exe'),
    true
  );
  assert.strictEqual(
    isAllowedReleaseDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123'),
    true
  );
  assert.strictEqual(
    isAllowedReleaseDownloadUrl('http://github.com/AananBhushan/soundsip/releases/download/v1.0.0/setup.exe'),
    false
  );
  assert.strictEqual(
    isAllowedReleaseDownloadUrl('https://evil.example.com/setup.exe'),
    false
  );
  assert.strictEqual(
    isAllowedReleaseDownloadUrl('https://localhost.attacker.com/setup.exe'),
    false
  );
});

test('compareSemver and isUpdateAvailable compare versions and versionCode accurately', () => {
  assert.strictEqual(compareSemver('1.2.0', '1.1.9'), 1);
  assert.strictEqual(compareSemver('v1.2.0', '1.2.0'), 0);
  assert.strictEqual(compareSemver('0.9.5', '1.0.0'), -1);

  assert.strictEqual(isUpdateAvailable('1.0.0', '1.0.1'), true);
  assert.strictEqual(isUpdateAvailable('1.0.1', '1.0.1'), false);
  assert.strictEqual(isUpdateAvailable('1.0.0', '1.0.0', 10, 11), true);
  assert.strictEqual(isUpdateAvailable('1.0.0', '1.0.1', 12, 12), false);
});

test('Ed25519 signManifest and verifyManifestSignature detect tampering', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const manifest = {
    platform: 'android',
    channel: 'stable',
    version: '1.2.0',
    versionCode: 24,
    downloadUrl: 'https://github.com/AananBhushan/soundsip/releases/download/v1.2.0/app-release.apk',
    sha256: 'abc123',
    sizeBytes: 12345678
  };

  const sig = signManifest(manifest, privateKey);
  assert.ok(sig.length > 20);
  assert.strictEqual(verifyManifestSignature(manifest, sig, publicKey), true);

  const tampered = { ...manifest, downloadUrl: 'https://evil.example/fake.apk' };
  assert.strictEqual(verifyManifestSignature(tampered, sig, publicKey), false);
});
