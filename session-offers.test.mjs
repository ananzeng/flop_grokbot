/**
 * Unit tests for session-offers.mjs.
 * Does not open a channel, spend, or touch wallets.
 */
import assert from 'node:assert/strict';
import { flopToRaw, PLANCK } from './durable-session.mjs';
import {
  rawToFlop,
  evaluateSpotTerms,
  publicOfferTerms,
  defaultOfferIndexer,
  parsePrecision,
  TESTNET_OFFER_INDEXER,
  DEVNET_OFFER_INDEXER,
  precheckMinerOffers,
  modelSlugMatches,
} from './session-offers.mjs';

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

test('rawToFlop formats whole and fractional raw units', () => {
  assert.equal(rawToFlop(11n * PLANCK), '11');
  assert.equal(rawToFlop(flopToRaw('3.5')), '3.5');
  assert.equal(rawToFlop(flopToRaw('0.9')), '0.9');
});

test('defaultOfferIndexer uses official mailbox on testnet and explorer on devnet', () => {
  assert.equal(defaultOfferIndexer('testnet', {}), TESTNET_OFFER_INDEXER);
  assert.equal(defaultOfferIndexer('devnet', {}), DEVNET_OFFER_INDEXER);
  assert.equal(defaultOfferIndexer('testnet', { FLOP_INDEXER_URL: 'https://example.test/idx/' }), 'https://example.test/idx');
});

test('modelSlugMatches is case-insensitive and accepts a trailing slug', () => {
  assert.equal(modelSlugMatches('Qwen/Qwen3-8B', 'qwen/qwen3-8b'), true);
  assert.equal(modelSlugMatches('Qwen/Qwen3-8B', 'Qwen3-8B'), true);
  assert.equal(modelSlugMatches('Qwen/Qwen3-8B', 'qwen/qwen3-1.7b'), false);
});

test('parsePrecision accepts codes and names', () => {
  assert.equal(parsePrecision('2'), 2);
  assert.equal(parsePrecision('BF16'), 2);
  assert.equal(parsePrecision({ INT8: null }), 3);
});

test('evaluateSpotTerms aborts when the miner offers nothing', () => {
  const r = evaluateSpotTerms({ offers: [], maxFlop: '3.5' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_OFFERS');
  assert.match(r.message, /miner offers nothing/);
  assert.match(r.message, /尚未送出任何交易/);
});

test('evaluateSpotTerms aborts when min escrow exceeds --max-flop', () => {
  const r = evaluateSpotTerms({
    offers: [{ offer: { miner: '5Hmt', minEscrow: flopToRaw('11'), maxDuration: 3600n, precision: 2 } }],
    maxFlop: '3.5',
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ESCROW_TOO_HIGH');
  assert.equal(r.requiredFlop, '11');
  assert.match(r.message, /miner requires 11 FLOP/);
  assert.match(r.message, /3\.5/);
  assert.match(r.message, /尚未送出任何交易/);
});

test('evaluateSpotTerms accepts a cheaper matching offer', () => {
  const r = evaluateSpotTerms({
    offers: [
      { offer: { minEscrow: flopToRaw('11'), maxDuration: 3600n } },
      { offer: { minEscrow: flopToRaw('3.5'), maxDuration: 3600n } },
    ],
    maxFlop: '3.5',
  });
  assert.equal(r.ok, true);
  assert.equal(r.requiredFlop, '3.5');
  assert.equal(r.cheapest.maxDuration, '3600');
});

test('publicOfferTerms hides signatures and exposes FLOP amounts', () => {
  const t = publicOfferTerms({
    offer: { minEscrow: 11n * PLANCK, maxDuration: 3600n, modelHash: Uint8Array.from({ length: 32 }, () => 1) },
    minerSignature: Uint8Array.from([9, 9]),
  });
  assert.equal(t.minEscrowFlop, '11');
  assert.equal(t.modelHash, `0x${'01'.repeat(32)}`);
  assert.equal('minerSignature' in t, false);
});

test('precheckMinerOffers throws before any tx when escrow is too high', async () => {
  await assert.rejects(
    () => precheckMinerOffers({
      api: {},
      miner: '5Hmtfq6pvbGLQnjmrcTuQX87anHmXKsS464Y7vAUBBJmhj9y',
      modelHash: `0x${'ab'.repeat(32)}`,
      precision: 2,
      indexerUrl: 'https://mailbox.testnet.flop.network',
      maxFlop: '3.5',
      listOffers: async () => ({
        indexerUrl: 'https://mailbox.testnet.flop.network',
        finalizedBlock: 1n,
        offers: [{ offer: { minEscrow: flopToRaw('11'), maxDuration: 3600n, precision: 2 } }],
      }),
    }),
    (err) => {
      assert.match(String(err.message), /miner requires 11 FLOP/);
      assert.equal(err.exitCode, 5);
      assert.equal(err.code, 'ESCROW_TOO_HIGH');
      return true;
    },
  );
});

await run();
