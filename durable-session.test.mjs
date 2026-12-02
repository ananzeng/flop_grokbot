/**
 * Unit tests for durable-session.mjs.
 * Does not enroll, spend, open a channel, or touch wallets.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  flopToRaw,
  PLANCK,
  jsonReplacer,
  persistSecretJson,
  publicIntentSummary,
  normalizeChannelState,
  recoveryForChannelState,
  shouldOpenNewSession,
  loadRpcHealthConfig,
  waitForRpcHealth,
  installProcessGuards,
  hexChannelId,
  TESTNET_DIRECT_MINER,
  DEFAULT_MAX_DURATION_BLOCKS,
  DEFAULT_RPC_HEALTH,
  DEFAULT_RPC_REQUEST_TIMEOUT_MS,
  blocksToMaxDurationSeconds,
  timeoutReadiness,
} from './durable-session.mjs';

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

test('flopToRaw converts whole and fractional FLOP to 10^18 units', () => {
  assert.equal(flopToRaw('1'), PLANCK);
  assert.equal(flopToRaw(1n * PLANCK), 1n * PLANCK);
  assert.equal(flopToRaw('0.9'), 900_000_000_000_000_000n);
  assert.equal(flopToRaw('0.90'), 900_000_000_000_000_000n);
  assert.equal(flopToRaw(0.9), 900_000_000_000_000_000n);
  assert.equal(flopToRaw('2.5'), 2n * PLANCK + 500_000_000_000_000_000n);
});

test('flopToRaw rejects invalid amounts', () => {
  assert.throws(() => flopToRaw(''), /無效/);
  assert.throws(() => flopToRaw('-1'), /無效/);
  assert.throws(() => flopToRaw('abc'), /無效/);
  assert.throws(() => flopToRaw('0.1234567890123456781'), /精度/);
});

test('jsonReplacer encodes bigint and Uint8Array', () => {
  const out = JSON.parse(JSON.stringify({ n: 90n, b: Uint8Array.from([1, 2, 255]) }, jsonReplacer));
  assert.equal(out.n, '90');
  assert.equal(out.b, '0x0102ff');
});

test('persistSecretJson writes mode 600 and publicIntentSummary hides the seed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flop-session-'));
  const path = join(dir, '.session-intent.json');
  try {
    persistSecretJson(path, {
      version: 1,
      channelId: '0xabc',
      miner: '5Hmt',
      sessionSeed: 'super-secret-seed',
      escrow: '1',
    });
    const st = statSync(path);
    assert.equal(st.mode & 0o777, 0o600);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(raw.sessionSeed, 'super-secret-seed');
    const pub = publicIntentSummary(raw);
    assert.equal(pub.channelId, '0xabc');
    assert.equal(pub.hasSessionSeed, true);
    assert.equal('sessionSeed' in pub, false);
    assert.equal(JSON.stringify(pub).includes('super-secret-seed'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeChannelState and recoveryForChannelState', () => {
  assert.equal(normalizeChannelState('PendingAck'), 'PendingAck');
  assert.equal(normalizeChannelState({ PendingAck: null }), 'PendingAck');
  assert.equal(normalizeChannelState({ Open: {} }), 'Open');
  assert.equal(recoveryForChannelState('PendingAck').action, 'expire');
  assert.equal(recoveryForChannelState('Open').action, 'timeout');
  assert.equal(recoveryForChannelState('Settled').action, 'none');
  assert.equal(recoveryForChannelState(null).action, 'none');
  assert.equal(recoveryForChannelState('Closed').action, 'none');
});

test('shouldOpenNewSession refuses a second forceOpen while one is pending', () => {
  assert.equal(shouldOpenNewSession(null).ok, true);
  assert.equal(shouldOpenNewSession({ status: 'settled' }).ok, true);
  assert.equal(shouldOpenNewSession({ status: 'expired' }).ok, true);
  assert.equal(shouldOpenNewSession({ status: 'timed_out' }).ok, true);
  assert.equal(shouldOpenNewSession({ status: 'missing' }).ok, true);
  const blocked = shouldOpenNewSession({ status: 'prepared', channelId: '0xab' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.channelId, '0xab');
  assert.match(blocked.reason, /forceOpen/);
  assert.equal(shouldOpenNewSession({ status: 'opened', channelId: '0xcd' }).ok, false);
});

test('loadRpcHealthConfig defaults and overrides', () => {
  const d = loadRpcHealthConfig({});
  assert.equal(d.need, DEFAULT_RPC_HEALTH.need);
  assert.equal(d.maxMs, 15_000);
  assert.equal(d.giveUpMs, 30 * 60_000);
  const o = loadRpcHealthConfig({
    FLOP_RPC_HEALTH_NEED: '3',
    FLOP_RPC_HEALTH_MAX_MS: '15000',
    FLOP_RPC_HEALTH_GIVE_UP_MS: '1000',
  });
  assert.equal(o.need, 3);
  assert.equal(o.maxMs, 15_000);
  assert.equal(o.giveUpMs, 1000);
});

test('waitForRpcHealth requires 3 consecutive fast probes and resets on a slow one', async () => {
  const times = [100, 200, 16_000, 100, 200, 300];
  let i = 0;
  let head = 10;
  const fetchImpl = async () => ({
    json: async () => ({ result: { number: `0x${(head++).toString(16)}` } }),
  });
  let now = 1_000_000;
  const sleeps = [];
  const result = await waitForRpcHealth({
    rpcHttp: 'https://example.invalid',
    config: { ...DEFAULT_RPC_HEALTH, maxMs: 15_000, giveUpMs: 60_000, pauseOkMs: 2, pauseFailMs: 7 },
    fetchImpl,
    now: () => {
      const t = now;
      now += times[Math.min(i, times.length - 1)];
      return t;
    },
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      i += 1;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.probes.length, 6);
  assert.deepEqual(result.probes.map((p) => p.fast), [true, true, false, true, true, true]);
  assert.equal(sleeps.includes(7), true);
});

test('waitForRpcHealth gives up after the deadline without claiming a spend happened', async () => {
  let now = 0;
  const result = await waitForRpcHealth({
    rpcHttp: 'https://example.invalid',
    config: { ...DEFAULT_RPC_HEALTH, maxMs: 15_000, giveUpMs: 1_000, pauseFailMs: 1, requestTimeoutMs: 20 },
    fetchImpl: async () => { throw new Error('slow'); },
    now: () => { const t = now; now += 600; return t; },
    sleepImpl: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RPC_SLOW_GAVE_UP');
  assert.match(result.message, /沒有開通道也沒有花錢/);
});

test('installProcessGuards swallows a single timeout and can be uninstalled', () => {
  const logs = [];
  const uninstall = installProcessGuards((m) => logs.push(m));
  process.emit('uncaughtException', new Error('WebSocket timeout after 180000ms'));
  process.emit('unhandledRejection', new Error('WebSocket timeout after 180000ms'));
  uninstall();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /uncaughtException/);
  assert.match(logs[1], /unhandledRejection/);
  const before = logs.length;
  process.emit('unhandledRejection', new Error('after uninstall'));
  assert.equal(logs.length, before);
});

test('hexChannelId and known testnet miner defaults', () => {
  assert.equal(hexChannelId('0xab'), '0xab');
  assert.equal(hexChannelId('ab'), '0xab');
  assert.equal(hexChannelId(Uint8Array.from([0, 1])), '0x0001');
  assert.equal(TESTNET_DIRECT_MINER.miner, '5Hmtfq6pvbGLQnjmrcTuQX87anHmXKsS464Y7vAUBBJmhj9y');
  assert.equal(TESTNET_DIRECT_MINER.endpoint, 'https://edge-01.f.tensormesh.app');
  assert.equal(TESTNET_DIRECT_MINER.model, 'qwen/qwen3-8b');
  assert.equal(TESTNET_DIRECT_MINER.maxFlop, '0.9');
  assert.equal(TESTNET_DIRECT_MINER.maxDurationBlocks, 3600);
  assert.equal('maxDurationSeconds' in TESTNET_DIRECT_MINER, false);
  assert.equal(DEFAULT_MAX_DURATION_BLOCKS, 3600);
  assert.equal(DEFAULT_RPC_REQUEST_TIMEOUT_MS, 180_000);
});

test('default max-duration is 3600 blocks and converts back through the SDK formula', () => {
  assert.equal(DEFAULT_MAX_DURATION_BLOCKS, 3600);
  // 6s blocks: 3600 blocks must map to seconds that the SDK converts back to 3600.
  const blockMs = 6000n;
  const seconds = blocksToMaxDurationSeconds(3600, blockMs);
  const sdkBlocks = (BigInt(seconds) * 1000n + blockMs - 1n) / blockMs;
  assert.equal(sdkBlocks, 3600n);
  const seconds12 = blocksToMaxDurationSeconds(1200, 12_000n);
  const sdk12 = (BigInt(seconds12) * 1000n + 12_000n - 1n) / 12_000n;
  assert.equal(sdk12, 1200n);
});

test('timeoutReadiness waits for openedAt + max-duration blocks', () => {
  const early = timeoutReadiness({ currentBlock: 100, openedAt: 10, maxDuration: 3600 });
  assert.equal(early.ready, false);
  assert.equal(early.readyAfter, 3610n);
  assert.equal(early.remainingBlocks, 3511n);
  assert.match(early.reason, /尚未超過 openedAt \+ max-duration/);
  const ready = timeoutReadiness({ currentBlock: 3611, openedAt: 10, maxDuration: 3600 });
  assert.equal(ready.ready, true);
  assert.equal(ready.remainingBlocks, 0n);
  const exact = timeoutReadiness({ currentBlock: 3610, openedAt: 10, maxDuration: 3600 });
  assert.equal(exact.ready, false);
});

run();
