/**
 * Unit tests for faucet-claim.mjs.
 * Does not claim, spend, or touch wallets.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseFundLoopOptions,
  parseFlopCliJson,
  extractTxHash,
  extractRetryAfterMs,
  classifyFaucetClaim,
  waitMsForAttempt,
  decideNonce,
  nextHigherNonce,
  describeFaucetLimits,
  runFaucetClaimLoop,
  DEFAULT_EVERY_SECONDS,
  DEFAULT_MAX_HOURS,
} from './faucet-claim.mjs';
import { spawnWithTimeout } from './spawn-timeout.mjs';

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

test('parseFundLoopOptions: --force --every 5 --max-hours 6', () => {
  const o = parseFundLoopOptions({ force: true, every: '5', 'max-hours': '6' });
  assert.equal(o.force, true);
  assert.equal(o.looping, true);
  assert.equal(o.everySeconds, 5);
  assert.equal(o.everyMs, 5000);
  assert.equal(o.maxHours, 6);
  assert.equal(o.maxMs, 6 * 60 * 60 * 1000);
});

test('parseFundLoopOptions: --every alone implies force and default max-hours', () => {
  const o = parseFundLoopOptions({ every: 5 });
  assert.equal(o.force, true);
  assert.equal(o.looping, true);
  assert.equal(o.everySeconds, 5);
  assert.equal(o.maxHours, DEFAULT_MAX_HOURS);
});

test('parseFundLoopOptions: no loop flags leaves default fund behavior', () => {
  const o = parseFundLoopOptions({});
  assert.equal(o.force, false);
  assert.equal(o.looping, false);
  assert.equal(o.everySeconds, null);
  assert.equal(o.maxHours, null);
});

test('parseFundLoopOptions: --force alone does not start a timed loop', () => {
  const o = parseFundLoopOptions({ force: true });
  assert.equal(o.force, true);
  assert.equal(o.looping, false);
});

test('parseFlopCliJson reads JSON from stderr after CLI noise', () => {
  const j = parseFlopCliJson('not json', 'warn\n{"ok":false,"code":"FAUCET_REFUSED","reason":"faucet_busy"}\n');
  assert.equal(j.reason, 'faucet_busy');
});

test('extractTxHash prefers txHash / tx_hash', () => {
  assert.equal(extractTxHash({ tx_hash: '0xabc' }), '0xabc');
  assert.equal(extractTxHash({ transaction: { hash: '0xdef' } }), '0xdef');
});

test('extractRetryAfterMs reads retry_after_seconds', () => {
  assert.equal(extractRetryAfterMs({ retry_after_seconds: 12 }), 12_000);
  assert.equal(extractRetryAfterMs({}, { 'retry-after': '8' }), 8_000);
});

test('classify: paid when a tx hash is present', () => {
  const c = classifyFaucetClaim({ ok: true, txHash: '0xpay', amount: 10 }, 200);
  assert.equal(c.kind, 'paid');
  assert.equal(c.stop, true);
  assert.equal(c.freshNonce, false);
  assert.equal(c.txHash, '0xpay');
  assert.equal(c.amount, 10);
});

test('classify: 503 faucet_busy / did not reach faucet is retryable with a fresh higher nonce', () => {
  const c = classifyFaucetClaim({
    ok: false,
    status: 503,
    code: 'FAUCET_REFUSED',
    reason: 'faucet_busy',
    message: 'claim queue is full; this attempt did not reach the faucet; nothing was paid',
    retry_after_seconds: 3,
  }, 503);
  assert.equal(c.kind, 'did_not_reach');
  assert.equal(c.stop, false);
  assert.equal(c.reuseNonce, false);
  assert.equal(c.freshNonce, true);
  assert.equal(c.retryAfterMs, 3000);
});

test('classify: 202 / pending switches to polling the same nonce', () => {
  const c = classifyFaucetClaim({ ok: true, status: 202, message: 'queued, pending settlement' }, 202);
  assert.equal(c.kind, 'queued');
  assert.equal(c.stop, false);
  assert.equal(c.reuseNonce, true);
  assert.equal(c.freshNonce, false);
});

test('classify: outcome unknown keeps the same nonce', () => {
  const c = classifyFaucetClaim({
    ok: false,
    code: 'FAUCET_OUTCOME_UNKNOWN',
    message: 'the claim may be in flight; do not sign a new one',
  }, 503);
  assert.equal(c.kind, 'unknown');
  assert.equal(c.stop, false);
  assert.equal(c.freshNonce, false);
  assert.equal(c.reuseNonce, true);
});

test('classify: HTTP 429 stops immediately', () => {
  const c = classifyFaucetClaim({
    ok: false,
    status: 429,
    code: 'RATE_LIMITED',
    reason: 'daily_cap',
    message: 'shared cap filled; nothing was paid',
  }, 429);
  assert.equal(c.kind, 'rate_limited');
  assert.equal(c.stop, true);
  assert.equal(c.freshNonce, false);
});

test('classify: abuse / ban message stops immediately even without 429', () => {
  const c = classifyFaucetClaim({
    ok: false,
    status: 403,
    code: 'FORBIDDEN',
    message: 'wallet banned for faucet abuse',
  }, 403);
  assert.equal(c.kind, 'rate_limited');
  assert.equal(c.stop, true);
});

test('classify: nonce expired / invalid / stale allows a fresh nonce', () => {
  for (const message of [
    'nonce expired',
    'this nonce is invalid',
    'nonce_stale',
    'this nonce was already used for another claim',
  ]) {
    const c = classifyFaucetClaim({ ok: false, status: 400, code: 'FAUCET_REFUSED', message }, 400);
    assert.equal(c.kind, 'nonce_invalid', message);
    assert.equal(c.stop, false, message);
    assert.equal(c.freshNonce, true, message);
  }
});

test('classify: explicit cooldown / ineligibility is a final refusal', () => {
  const c = classifyFaucetClaim({
    ok: false,
    status: 403,
    reason: 'ineligible',
    message: 'not eligible: spend required before rollover',
  }, 403);
  assert.equal(c.kind, 'refused');
  assert.equal(c.stop, true);
  assert.equal(c.freshNonce, false);
});

test('waitMsForAttempt respects Retry-After over the 5s interval, and the time cap', () => {
  assert.equal(waitMsForAttempt({ everyMs: 5000, retryAfterMs: 20_000 }), 20_000);
  assert.equal(waitMsForAttempt({ everyMs: 5000, retryAfterMs: 1000 }), 5000);
  assert.equal(waitMsForAttempt({ everyMs: 5000, retryAfterMs: 20_000, remainingMs: 8000 }), 8000);
});

test('decideNonce only rotates when classification asks for a fresh nonce', () => {
  const next = () => 'new-1';
  assert.deepEqual(decideNonce('old', { freshNonce: false }, next), { nonce: 'old', rotated: false });
  assert.deepEqual(decideNonce('old', { freshNonce: true }, next), { nonce: 'new-1', rotated: true });
});

test('nextHigherNonce always returns a strictly higher numeric nonce', () => {
  assert.equal(nextHigherNonce('100', '200'), '200');
  assert.equal(nextHigherNonce('100', '50'), '101');
  assert.equal(nextHigherNonce('100', '100'), '101');
});

test('describeFaucetLimits mentions minimumRefillSpendFlop when the faucet publishes it', () => {
  const d = describeFaucetLimits({
    faucet: { agent: { minimumRefillSpendFlop: '0.5', refillFlop: 10, rolling24HourCapFlop: 10 } },
  });
  assert.equal(d.minimumRefillSpendFlop, '0.5');
  assert.match(d.message, /0\.5 FLOP/);
  assert.match(d.message, /minimumRefillSpendFlop/);
});

test('loop signs a fresh higher nonce after faucet_busy / did-not-reach, then pays', async () => {
  const seen = [];
  let minted = 1000;
  const result = await runFaucetClaimLoop({
    everyMs: 0,
    maxMs: 60_000,
    newNonce: () => { minted += 1; return String(minted); },
    submitClaim: async (nonce) => {
      seen.push(nonce);
      if (seen.length < 3) {
        return {
          status: 503,
          json: {
            ok: false,
            status: 503,
            code: 'FAUCET_REFUSED',
            reason: 'faucet_busy',
            message: 'claim queue is full; this attempt did not reach the faucet; nothing was paid',
          },
        };
      }
      return { status: 200, json: { ok: true, txHash: '0xok', amount: 10 } };
    },
    sleepFn: async () => {},
  });
  assert.deepEqual(seen, ['1001', '1002', '1003']);
  assert.equal(result.stopReason, 'paid');
  assert.equal(result.paid, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.txHash, '0xok');
  assert.equal(result.nonce, '1003');
  assert.ok(BigInt(seen[1]) > BigInt(seen[0]));
  assert.ok(BigInt(seen[2]) > BigInt(seen[1]));
});

test('loop polls the same nonce after queued / unknown and never signs a second one', async () => {
  const seen = [];
  let n = 0;
  const result = await runFaucetClaimLoop({
    everyMs: 0,
    maxMs: 60_000,
    newNonce: () => { throw new Error('must not mint a second nonce'); },
    loadNonce: () => 'pending-9',
    submitClaim: async (nonce) => {
      seen.push(nonce);
      n += 1;
      if (n === 1) return { status: 202, json: { ok: true, status: 202, message: 'accepted, pending' } };
      if (n === 2) {
        return {
          status: 503,
          json: { ok: false, code: 'FAUCET_OUTCOME_UNKNOWN', message: 'the claim may be in flight; do not sign a new one' },
        };
      }
      return { status: 200, json: { ok: true, tx_hash: '0xlater' } };
    },
    sleepFn: async () => {},
  });
  assert.deepEqual(seen, ['pending-9', 'pending-9', 'pending-9']);
  assert.equal(result.stopReason, 'paid');
  assert.equal(result.txHash, '0xlater');
});

test('loop signs a fresh nonce only after the faucet says the old one is stale', async () => {
  const seen = [];
  let minted = 0;
  const result = await runFaucetClaimLoop({
    everyMs: 0,
    maxMs: 60_000,
    newNonce: () => { minted += 1; return `fresh-${minted}`; },
    submitClaim: async (nonce) => {
      seen.push(nonce);
      if (nonce === 'fresh-1') {
        return { status: 400, json: { ok: false, code: 'FAUCET_REFUSED', message: 'nonce expired' } };
      }
      return { status: 200, json: { ok: true, txHash: '0xnew' } };
    },
    sleepFn: async () => {},
  });
  assert.deepEqual(seen, ['fresh-1', 'fresh-2']);
  assert.equal(minted, 2);
  assert.equal(result.stopReason, 'paid');
  assert.equal(result.txHash, '0xnew');
});

test('loop stops immediately on HTTP 429 and does not submit again', async () => {
  let calls = 0;
  const result = await runFaucetClaimLoop({
    everyMs: 0,
    maxMs: 60_000,
    newNonce: () => 'n-429',
    submitClaim: async () => {
      calls += 1;
      return { status: 429, json: { ok: false, status: 429, code: 'RATE_LIMITED', reason: 'daily_cap', message: 'too many requests' } };
    },
    sleepFn: async () => { throw new Error('should not wait-and-retry after 429'); },
  });
  assert.equal(calls, 1);
  assert.equal(result.stopReason, 'rate_limited');
  assert.equal(result.paid, false);
  assert.equal(result.attempts, 1);
});

test('loop stops when the time cap is reached', async () => {
  let now = 0;
  let calls = 0;
  const result = await runFaucetClaimLoop({
    everyMs: 1000,
    maxMs: 2500,
    nowMs: () => now,
    newNonce: () => 'n-cap',
    submitClaim: async () => {
      calls += 1;
      now += 10;
      return {
        status: 503,
        json: { ok: false, status: 503, reason: 'faucet_busy', message: 'claim queue is full; this attempt did not reach the faucet' },
      };
    },
    sleepFn: async (ms) => { now += ms; },
  });
  assert.ok(calls >= 2);
  assert.ok(calls <= 4);
  assert.equal(result.stopReason, 'max_time');
  assert.equal(result.paid, false);
});

test('default interval and cap match the requested 5s / 6h mode', () => {
  assert.equal(DEFAULT_EVERY_SECONDS, 5);
  assert.equal(DEFAULT_MAX_HOURS, 6);
});

test('loop logs a start line before each submit', async () => {
  const starts = [];
  const result = await runFaucetClaimLoop({
    everyMs: 0,
    maxMs: 60_000,
    newNonce: () => 'n-start',
    submitClaim: async () => ({ status: 200, json: { ok: true, txHash: '0xstart', amount: 10 } }),
    sleepFn: async () => {},
    onAttemptStart: (ev) => { starts.push(ev); },
  });
  assert.equal(result.stopReason, 'paid');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].attempt, 1);
  assert.equal(starts[0].nonce, 'n-start');
  assert.ok(starts[0].remainingMs > 0);
});

test('loop returns max_time within the deadline when the CLI ignores SIGTERM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-faucet-stall-'));
  const starts = [];
  try {
    const script = join(dir, 'ignore-sigterm.mjs');
    writeFileSync(script, [
      'process.on("SIGTERM", () => {});',
      'process.on("SIGINT", () => {});',
      'setInterval(() => {}, 10_000);',
    ].join('\n'), 'utf8');

    const start = Date.now();
    let childPid = null;
    const result = await runFaucetClaimLoop({
      everyMs: 0,
      maxMs: 800,
      killGraceMs: 300,
      newNonce: () => 'n-stall',
      submitClaim: (_nonce, opts = {}) => spawnWithTimeout(process.execPath, [script], {
        timeout: opts.timeoutMs ?? 180_000,
        signal: opts.signal,
        killGraceMs: 300,
        forceResolveMs: 500,
      }).then((res) => {
        childPid = res.pid;
        return {
          json: null,
          status: 0,
          timeout: res.timedOut,
          error: 'CLI wait timed out',
          parseError: true,
        };
      }),
      onAttemptStart: (ev) => { starts.push(ev); },
      sleepFn: async () => {},
    });
    const elapsed = Date.now() - start;
    assert.equal(result.stopReason, 'max_time');
    assert.equal(result.paid, false);
    assert.ok(starts.length >= 1, 'stall watchdog should log a start line for the hung attempt');
    assert.equal(starts[0].nonce, 'n-stall');
    assert.ok(elapsed < 4000, `loop should return within the deadline; elapsed ${elapsed}ms`);
    assert.ok(elapsed >= 700, `should wait until the cap; elapsed ${elapsed}ms`);
    if (childPid) {
      let alive = true;
      try { process.kill(childPid, 0); } catch { alive = false; }
      assert.equal(alive, false, `child pid ${childPid} still alive after max_time`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await run();
