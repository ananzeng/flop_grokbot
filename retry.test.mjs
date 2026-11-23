/**
 * Unit tests for retry.mjs. Run: node retry.test.mjs
 * Does not enroll, spend, or touch wallets.
 */
import assert from 'node:assert/strict';
import {
  loadRetryConfig,
  parseRetryAfter,
  computeBackoffMs,
  classifyHttp,
  classifyReceiptState,
  isAlreadyFunded,
  isFaucetDailyLimit,
  isAlreadyEnrolled,
  withRetry,
  RetryableError,
  RetryStopError,
  isAbortError,
  sleepWithAbort,
  DEFAULTS,
} from './retry.mjs';

let passed = 0;
let failed = 0;
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

async function run() {
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`ok  - ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`fail - ${t.name}`);
      console.error(err);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed, ${tests.length} total`);
  if (failed) process.exit(1);
}

test('RETRY_MAX=0 means unlimited (config.max is 0)', () => {
  const cfg = loadRetryConfig({ RETRY_MAX: '0' });
  assert.equal(cfg.max, 0);
  assert.equal(cfg.baseMs, DEFAULTS.baseMs);
  assert.equal(cfg.maxMs, DEFAULTS.maxMs);
  assert.equal(cfg.jitter, true);
});

test('loadRetryConfig reads base, cap, and jitter=off', () => {
  const cfg = loadRetryConfig({
    RETRY_MAX: '5',
    RETRY_BASE_MS: '1000',
    RETRY_MAX_MS: '8000',
    RETRY_JITTER: '0',
  });
  assert.equal(cfg.max, 5);
  assert.equal(cfg.baseMs, 1000);
  assert.equal(cfg.maxMs, 8000);
  assert.equal(cfg.jitter, false);
});

test('parseRetryAfter accepts delta-seconds', () => {
  assert.equal(parseRetryAfter(5), 5000);
  assert.equal(parseRetryAfter('12'), 12000);
});

test('parseRetryAfter accepts HTTP-date', () => {
  const now = Date.parse('Wed, 21 Nov 2026 04:00:00 GMT');
  const ms = parseRetryAfter('Wed, 21 Nov 2026 04:00:30 GMT', now);
  assert.equal(ms, 30_000);
});

test('computeBackoffMs doubles then caps, no jitter', () => {
  const cfg = { baseMs: 1000, maxMs: 8000, jitter: false };
  assert.equal(computeBackoffMs(1, cfg, null, () => 0), 1000);
  assert.equal(computeBackoffMs(2, cfg, null, () => 0), 2000);
  assert.equal(computeBackoffMs(3, cfg, null, () => 0), 4000);
  assert.equal(computeBackoffMs(4, cfg, null, () => 0), 8000);
  assert.equal(computeBackoffMs(8, cfg, null, () => 0), 8000);
});

test('computeBackoffMs jitter stays within [50%, 100%] of cap-limited delay', () => {
  const cfg = { baseMs: 2000, maxMs: 60_000, jitter: true };
  for (const r of [0, 0.5, 1]) {
    const delay = computeBackoffMs(1, cfg, null, () => r);
    assert.ok(delay >= 1000 && delay <= 2000, `delay ${delay} for r=${r}`);
  }
});

test('Retry-After is honored even when larger than maxMs', () => {
  const cfg = { baseMs: 1000, maxMs: 2000, jitter: false };
  assert.equal(computeBackoffMs(1, cfg, 45_000, () => 0), 45_000);
});

test('classifyHttp: 200 + health ok', () => {
  const c = classifyHttp({ ok: true, status: 200, json: { status: 'ok' } }, { context: 'health' });
  assert.equal(c.kind, 'ok');
});

test('classifyHttp: 503 no_live_offers is retry (health and generic)', () => {
  const res = { ok: false, status: 503, json: { status: 'degraded', error: 'no_live_offers' }, headers: {} };
  assert.equal(classifyHttp(res, { context: 'health' }).kind, 'retry');
  assert.equal(classifyHttp(res, { context: 'generic' }).kind, 'retry');
});

test('classifyHttp: health 200 but status not ok is retry', () => {
  const c = classifyHttp({ ok: true, status: 200, json: { status: 'degraded', dependencies: { catalog: 'no_live_offers' } } }, { context: 'health' });
  assert.equal(c.kind, 'retry');
});

test('classifyHttp: timeout and network are retry', () => {
  assert.equal(classifyHttp({ ok: false, status: 0, error: 'timeout', message: 'timed out' }).kind, 'retry');
  assert.equal(classifyHttp({ ok: false, status: 0, error: 'TypeError', message: 'fetch failed' }).kind, 'retry');
});

test('classifyHttp: 5xx and 429 retry; 429 keeps Retry-After', () => {
  assert.equal(classifyHttp({ ok: false, status: 500, json: {}, headers: {} }).kind, 'retry');
  assert.equal(classifyHttp({ ok: false, status: 524, json: {}, headers: {} }).kind, 'retry');
  const r = classifyHttp({ ok: false, status: 429, json: {}, headers: { 'retry-after': '7' } });
  assert.equal(r.kind, 'retry');
  assert.equal(r.retryAfterMs, 7000);
});

test('classifyHttp: 400/401/403 invalid are permanent (except known transient codes)', () => {
  assert.equal(classifyHttp({ ok: false, status: 400, json: { error: 'invalid_request' }, headers: {} }).kind, 'permanent');
  assert.equal(classifyHttp({ ok: false, status: 401, json: { error: 'unauthorized' }, headers: {} }).kind, 'permanent');
  assert.equal(classifyHttp({ ok: false, status: 403, json: { error: 'forbidden' }, headers: {} }).kind, 'permanent');
  const unfunded = classifyHttp({ ok: false, status: 403, json: { error: 'wallet_unfunded' }, headers: {} }, { context: 'enroll' });
  assert.equal(unfunded.kind, 'retry');
});

test('already funded / already enrolled classified as skip', () => {
  assert.equal(isAlreadyFunded({ json: { success: false, reason: 'already_funded' } }), true);
  assert.equal(isAlreadyEnrolled({ status: 409, json: { error: 'already_enrolled' } }), true);
  const f = classifyHttp({ ok: false, status: 400, json: { reason: 'already claimed' }, headers: {} }, { context: 'faucet' });
  assert.equal(f.kind, 'skip');
  const e = classifyHttp({ ok: false, status: 409, json: { error: 'wallet already enrolled' }, headers: {} }, { context: 'enroll' });
  assert.equal(e.kind, 'skip');
});

test('faucet daily limit: wait-reset if Retry-After, otherwise stop (do not hammer)', () => {
  const withReset = classifyHttp(
    { ok: false, status: 429, json: { reason: 'daily_limit' }, headers: { 'retry-after': '3600' } },
    { context: 'faucet' },
  );
  assert.equal(withReset.kind, 'wait-reset');
  assert.equal(withReset.retryAfterMs, 3_600_000);

  const noReset = classifyHttp(
    { ok: false, status: 403, json: { reason: 'daily limit reached' }, headers: {} },
    { context: 'faucet' },
  );
  assert.equal(noReset.kind, 'stop');
  assert.equal(isFaucetDailyLimit({ json: { message: 'Please try again in 24 hours' } }), true);
});

test('withRetry succeeds after transient failures (RETRY_MAX=5)', async () => {
  let n = 0;
  const result = await withRetry('unit', async () => {
    n += 1;
    if (n < 3) throw new RetryableError('transient');
    return 'ok';
  }, {
    config: { max: 5, baseMs: 10, maxMs: 20, jitter: false },
    logAttempts: 'always',
  });
  assert.equal(result, 'ok');
  assert.equal(n, 3);
});

test('withRetry stops at RETRY_MAX and surfaces RetryStopError', async () => {
  let n = 0;
  await assert.rejects(
    () => withRetry('unit-max', async () => {
      n += 1;
      throw new RetryableError('still down');
    }, { config: { max: 3, baseMs: 5, maxMs: 10, jitter: false } }),
    (err) => err instanceof RetryStopError && /已重試 3 次/.test(err.message),
  );
  assert.equal(n, 3);
});

test('withRetry does not retry permanent RetryStopError', async () => {
  let n = 0;
  await assert.rejects(
    () => withRetry('unit-perm', async () => {
      n += 1;
      throw new RetryStopError('bad request', { exitCode: 4 });
    }, { config: { max: 5, baseMs: 5, maxMs: 10, jitter: false } }),
    (err) => err instanceof RetryStopError && err.exitCode === 4,
  );
  assert.equal(n, 1);
});

test('withRetry honors Retry-After (wait at least that long)', async () => {
  const t0 = Date.now();
  let n = 0;
  await withRetry('unit-ra', async () => {
    n += 1;
    if (n === 1) throw new RetryableError('slow down', { retryAfterMs: 80 });
    return true;
  }, { config: { max: 3, baseMs: 5, maxMs: 10, jitter: false } });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 70, `elapsed ${elapsed} should honor Retry-After 80ms`);
  assert.equal(n, 2);
});

test('sleepWithAbort / withRetry stop cleanly when aborted (Ctrl-C analogue)', async () => {
  const ac = new AbortController();
  let started = false;
  const p = withRetry('unit-abort', async () => {
    started = true;
    throw new RetryableError('nope');
  }, { config: { max: 0, baseMs: 5_000, maxMs: 5_000, jitter: false }, signal: ac.signal });
  // Wait until the first failure has scheduled a long sleep, then abort.
  await new Promise((r) => setTimeout(r, 30));
  ac.abort();
  await assert.rejects(p, (err) => isAbortError(err));
  assert.equal(started, true);
});

test('sleepWithAbort throws immediately if already aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => sleepWithAbort(1000, ac.signal), (err) => isAbortError(err));
});

test('classifyReceiptState: reserved/estimated pending, settled success, released without channel is retryable', () => {
  assert.equal(classifyReceiptState({ state: 'reserved' }).kind, 'pending');
  assert.equal(classifyReceiptState({ state: 'estimated' }).kind, 'pending');
  assert.equal(classifyReceiptState({ state: 'settled', settled_spend: 0.01 }).kind, 'settled');
  const released = classifyReceiptState({
    state: 'released',
    response_status: 503,
    reserved_spend: 7.2e-05,
    settled_spend: null,
    channel_id: null,
    terminal_event: null,
  });
  assert.equal(released.kind, 'released');
  assert.equal(released.hasChannel, false);
});

test('classifyReceiptState: released with channel or settled spend is terminal (do not resend)', () => {
  assert.equal(classifyReceiptState({ state: 'released', channel_id: '0xabc' }).kind, 'terminal-failed');
  assert.equal(classifyReceiptState({ state: 'released', settled_spend: 0.002 }).kind, 'terminal-failed');
  assert.equal(classifyReceiptState({ state: 'failed' }).kind, 'terminal-failed');
});

await run();
