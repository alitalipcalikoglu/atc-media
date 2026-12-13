import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight steps and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = testConfig();
  assert.equal(c.forceExitMs, Config.DEFAULT_CLAMD_TIMEOUT_MS + c.variantWaitTimeoutMs + Config.DEFAULT_WEBHOOK_TIMEOUT_MS + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(c.forceExitMs, 80_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(testConfig({ CLAMD_HOST: 'clamd.test', CLAMD_TIMEOUT_MS: '40000' }).forceExitMs, 90_000, 'a configured scanner timeout replaces the default');
  assert.equal(testConfig({ WEBHOOK_OUT_URL: 'https://hooks.test', WEBHOOK_OUT_API_KEY: 'w'.repeat(40), WEBHOOK_OUT_TIMEOUT_MS: '20000' }).forceExitMs, 90_000, 'a configured event delivery timeout replaces the default');
  assert.equal(testConfig({ AUDIT_DRAIN_MS: '30s' }).auditDrainMs, 30_000);
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
