/**
 * Unit tests for spawn-timeout.mjs.
 * Spawns only local throwaway processes; does not claim, spend, or touch wallets.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnWithTimeout, DEFAULT_SIGKILL_GRACE_MS } from './spawn-timeout.mjs';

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

function writeIgnoreSigtermScript(dir) {
  const file = join(dir, 'ignore-sigterm.mjs');
  writeFileSync(file, `${'//' } ignore SIGTERM and stay alive\n`
    + 'process.on("SIGTERM", () => {});\n'
    + 'process.on("SIGINT", () => {});\n'
    + 'setInterval(() => {}, 10_000);\n'
    + 'if (process.stdout) process.stdout.write("ready\\n");\n', 'utf8');
  return file;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('DEFAULT_SIGKILL_GRACE_MS is a few seconds', () => {
  assert.equal(DEFAULT_SIGKILL_GRACE_MS, 5_000);
});

test('a child that exits quickly is not killed and returns its status', async () => {
  const res = await spawnWithTimeout(process.execPath, ['-e', 'process.stdout.write("hi"); process.exit(0);'], {
    timeout: 5_000,
    killGraceMs: 200,
  });
  assert.equal(res.status, 0);
  assert.equal(res.timedOut, false);
  assert.equal(res.killed, false);
  assert.match(res.stdout, /hi/);
  assert.equal(res.error, null);
});

test('a child that ignores SIGTERM is SIGKILLed and the promise resolves within the deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-spawn-timeout-'));
  try {
    const script = writeIgnoreSigtermScript(dir);
    const start = Date.now();
    const res = await spawnWithTimeout(process.execPath, [script], {
      timeout: 400,
      killGraceMs: 300,
      forceResolveMs: 500,
    });
    const elapsed = Date.now() - start;
    assert.equal(res.timedOut, true);
    assert.equal(res.killed, true);
    assert.equal(res.signal, 'SIGKILL');
    assert.equal(res.error?.code, 'ETIMEDOUT');
    assert.ok(elapsed >= 400, `expected at least the 400ms timeout, got ${elapsed}ms`);
    assert.ok(elapsed < 2500, `should not hang; elapsed ${elapsed}ms`);
    assert.equal(isAlive(res.pid), false, `child pid ${res.pid} still alive`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('abort signal starts the SIGTERM then SIGKILL sequence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-spawn-abort-'));
  try {
    const script = writeIgnoreSigtermScript(dir);
    const ac = new AbortController();
    const start = Date.now();
    const pending = spawnWithTimeout(process.execPath, [script], {
      timeout: 30_000,
      killGraceMs: 300,
      forceResolveMs: 500,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 200);
    const res = await pending;
    const elapsed = Date.now() - start;
    assert.equal(res.killed, true);
    assert.ok(elapsed < 2500, `should not hang; elapsed ${elapsed}ms`);
    assert.equal(isAlive(res.pid), false, `child pid ${res.pid} still alive`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing binary settles with ENOENT and does not hang', async () => {
  const res = await spawnWithTimeout('/no/such/flop-cli-binary-for-tests', [], {
    timeout: 1_000,
    killGraceMs: 100,
  });
  assert.ok(res.error);
  assert.equal(res.error.code, 'ENOENT');
  assert.equal(res.timedOut, false);
});

await run();
