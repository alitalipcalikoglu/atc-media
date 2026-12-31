import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError, VariantPreset } from '../src/config.js';
import { fullEnv, testConfig } from './helpers.js';

test('defaults apply, required values enforced', () => {
  const c = testConfig();
  assert.equal(c.port, 3003);
  assert.deepEqual(c.allowedTypes, ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'application/pdf']);
  assert.deepEqual(c.variants.map((v) => v.name), ['thumb', 'small', 'medium', 'large']);
  assert.deepEqual(c.variants[0], { name: 'thumb', width: 200, height: 200, fit: 'cover' });
  assert.deepEqual(c.variants[1], { name: 'small', width: 400, height: null, fit: 'inside' });
  assert.deepEqual(c.corsOrigins, []);
  for (const missing of ['MEDIA_API_KEYS', 'PUBLIC_BASE_URL', 'SIGNING_SECRET']) {
    assert.throws(() => Config.fromEnv({ ...fullEnv(), [missing]: '' }), ConfigError, missing);
  }
});

test('rejects malformed values', () => {
  const bad = [
    { PUBLIC_BASE_URL: 'https://media.test.local/path' }, { SIGNING_SECRET: 'short' }, { ALLOWED_TYPES: 'image/jpeg,text/html' },
    { VARIANTS: 'thumb:200,thumb:300' }, { VARIANTS: 'original:200' }, { VARIANTS: 'big:5000' }, { VARIANTS: 'Thumb:200' },
    { CORS_ORIGINS: 'https://a.com/path' }, { MAX_UPLOAD_BYTES: '10' }, { TLS_CERT_PATH: '/c.pem' }, { VARIANT_QUALITY: '0' },
  ];
  for (const o of bad) assert.throws(() => Config.fromEnv({ ...fullEnv(), ...o }), ConfigError, JSON.stringify(o));
  assert.deepEqual(VariantPreset.parse('hero:1200x600:inside'), { name: 'hero', width: 1200, height: 600, fit: 'inside' });
  assert.deepEqual(testConfig({ CORS_ORIGINS: 'https://app.test.local, *' }).corsOrigins, ['https://app.test.local', '*']);
  assert.deepEqual(testConfig({ ALLOWED_TYPES: '' }).allowedTypes, Config.DEFAULT_TYPES.split(','), 'an empty value takes the default list');
});

test('Stage 8: STORAGE_DRIVER — only "local" is valid, unknown fails fast at startup', () => {
  assert.equal(testConfig().storageDriver, 'local', 'default');
  assert.equal(testConfig({ STORAGE_DRIVER: 'local' }).storageDriver, 'local');
  assert.throws(() => Config.fromEnv({ ...fullEnv(), STORAGE_DRIVER: 's3' }), (e) => e instanceof ConfigError && /STORAGE_DRIVER/.test(e.message));
});

test('Stage 8: SIGNING_SECRET_PREVIOUS — optional, validated the same as SIGNING_SECRET, must differ from it', () => {
  assert.equal(testConfig().signingSecretPrevious, undefined, 'no rotation in progress by default');
  const K2 = 'k'.repeat(40);
  assert.equal(testConfig({ SIGNING_SECRET: K2, SIGNING_SECRET_PREVIOUS: 's'.repeat(40) }).signingSecretPrevious, 's'.repeat(40));
  assert.throws(() => Config.fromEnv({ ...fullEnv(), SIGNING_SECRET_PREVIOUS: 'short' }), (e) => e instanceof ConfigError && /SIGNING_SECRET_PREVIOUS/.test(e.message));
  assert.throws(() => Config.fromEnv({ ...fullEnv(), SIGNING_SECRET_PREVIOUS: fullEnv().SIGNING_SECRET }), (e) => e instanceof ConfigError && /must not be the same/.test(e.message));
});

test('Stage 8: MAX_CONCURRENT_VARIANTS and VARIANT_WAIT_TIMEOUT_MS have sane defaults and validated ranges', () => {
  const c = testConfig();
  assert.equal(c.maxConcurrentVariants, 4);
  assert.equal(c.variantWaitTimeoutMs, 30_000);
  assert.equal(testConfig({ MAX_CONCURRENT_VARIANTS: '1' }).maxConcurrentVariants, 1);
  assert.throws(() => Config.fromEnv({ ...fullEnv(), MAX_CONCURRENT_VARIANTS: '0' }), ConfigError);
  assert.throws(() => Config.fromEnv({ ...fullEnv(), VARIANT_WAIT_TIMEOUT_MS: '100' }), ConfigError);
});

test('Config: KEY_MAX_UPLOAD_BYTES maps key ids to limits and rejects unknown keys', () => {
  const base = { ...fullEnv(), MEDIA_API_KEYS: `a:${'a'.repeat(40)},b:${'b'.repeat(40)}` };
  assert.deepEqual({ ...Config.fromEnv({ ...base, KEY_MAX_UPLOAD_BYTES: 'b:1073741824' }).keyMaxUploadBytes }, { b: 1073741824 });
  assert.throws(() => Config.fromEnv({ ...base, KEY_MAX_UPLOAD_BYTES: 'ghost:5000' }), (e) => e instanceof ConfigError && /unknown key "ghost"/.test(e.message));
  assert.throws(() => Config.fromEnv({ ...base, KEY_MAX_UPLOAD_BYTES: 'a:12' }), ConfigError);
});

test('contract: keys carry the platform role, ADMIN_KEYS still grants admin, PUBLIC_BASE_URL must be https, PORT 0 only for tests', () => {
  const c = testConfig({ MEDIA_API_KEYS: `a:${'a'.repeat(40)}:read,b:${'b'.repeat(40)},c:${'c'.repeat(40)}:admin,d:${'d'.repeat(40)}:write`, ADMIN_KEYS: 'b' });
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['a', 'read'], ['b', 'admin'], ['c', 'admin'], ['d', 'write']], 'no role means readwrite unless ADMIN_KEYS lists the id');
  assert.deepEqual(c.adminKeys, ['b', 'c']);
  assert.throws(() => testConfig({ MEDIA_API_KEYS: `a:${'a'.repeat(40)}:owner` }), (e) => e instanceof ConfigError && /must be one of/.test(e.message));
  assert.throws(() => testConfig({ PUBLIC_BASE_URL: 'http://media.local' }), /ALLOW_INSECURE_URLS/);
  assert.equal(testConfig({ PUBLIC_BASE_URL: 'http://media.local', ALLOW_INSECURE_URLS: 'true' }).publicBaseUrl, 'http://media.local');
  assert.throws(() => testConfig({ PORT: '0' }), /ALLOW_EPHEMERAL_PORT/);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => testConfig(o);
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});

test('config: a read key is never made an admin by a list; READ_ALL_KEYS takes read keys only', () => {
  const keys = { MEDIA_API_KEYS: `a:${'a'.repeat(40)}:read,b:${'b'.repeat(40)}` };
  assert.throws(() => testConfig({ ...keys, ADMIN_KEYS: 'a' }), /whose role in MEDIA_API_KEYS is read; list it in READ_ALL_KEYS/);
  assert.throws(() => testConfig({ ...keys, READ_ALL_KEYS: 'b' }), /is for keys with the read role/);
  assert.throws(() => testConfig({ ...keys, READ_ALL_KEYS: 'ghost' }), /unknown key "ghost"/);
  assert.throws(() => testConfig({ MEDIA_API_KEYS: `a:${'a'.repeat(40)}:read:enduser`, DEFAULT_QUOTA_BYTES: '1000', READ_ALL_KEYS: 'a' }), /must not be listed in READ_ALL_KEYS/);
  const c = testConfig({ ...keys, READ_ALL_KEYS: 'a' });
  assert.deepEqual([c.apiKeys.map((k) => [k.id, k.role, k.allOwners]), c.adminKeys], [[['a', 'read', true], ['b', 'readwrite', false]], []]);
});
