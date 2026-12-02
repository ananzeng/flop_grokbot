/**
 * Read-only signed spot-offer precheck used before forceOpen, and by `session offers`.
 * Uses the official SDK `listDirectSessionOffers` (no wallet, no extrinsic).
 */
import { flopToRaw, PLANCK } from './durable-session.mjs';

export const DEFAULT_DISCOVERY_MAX_FLOP = '1000000';
export const DEVNET_OFFER_INDEXER = 'https://explorer.devnet.flop.network';
export const TESTNET_OFFER_INDEXER = 'https://mailbox.testnet.flop.network';
export const PRECISION_NAMES = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'];

export function defaultOfferIndexer(network, env = process.env) {
  if (env.FLOP_INDEXER_URL) return String(env.FLOP_INDEXER_URL).replace(/\/$/, '');
  if (network === 'devnet') return DEVNET_OFFER_INDEXER;
  if (network === 'testnet') return TESTNET_OFFER_INDEXER;
  if (network === 'local') return 'http://127.0.0.1:4000';
  return null;
}

export function rawToFlop(raw) {
  const v = BigInt(raw);
  const sign = v < 0n ? '-' : '';
  const n = v < 0n ? -v : v;
  const whole = n / PLANCK;
  const frac = n % PLANCK;
  if (frac === 0n) return `${sign}${whole}`;
  const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
  return `${sign}${whole}.${fracStr}`;
}

export function parsePrecision(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5) return value;
  const s = String(value).trim();
  if (/^[0-5]$/.test(s)) return Number(s);
  const i = PRECISION_NAMES.indexOf(s.toUpperCase());
  if (i >= 0) return i;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1) return parsePrecision(keys[0]);
  }
  throw new Error(`--precision 必須是 0..5 或 ${PRECISION_NAMES.join('/')}（收到 ${value}）`);
}

function asBigInt(value, label) {
  if (typeof value === 'bigint') return value;
  if (value == null || value === '') throw new Error(`缺少 ${label}`);
  const s = String(value).replace(/_/g, '').replace(/,/g, '');
  if (!/^-?\d+$/.test(s)) throw new Error(`${label} 不是整數：${value}`);
  return BigInt(s);
}

export function publicOfferTerms(offerLike) {
  const offer = offerLike?.offer && typeof offerLike.offer === 'object' ? offerLike.offer : offerLike;
  if (!offer || typeof offer !== 'object') return null;
  const minEscrow = offer.minEscrow != null ? asBigInt(offer.minEscrow, 'minEscrow') : null;
  const maxDuration = offer.maxDuration != null ? asBigInt(offer.maxDuration, 'maxDuration') : null;
  const modelHash = offer.modelHash instanceof Uint8Array
    ? `0x${Buffer.from(offer.modelHash).toString('hex')}`
    : (offer.modelHash != null ? String(offer.modelHash) : null);
  return {
    miner: offer.miner != null ? String(offer.miner) : null,
    modelHash,
    precision: offer.precision != null ? Number(offer.precision) : null,
    minEscrow: minEscrow != null ? minEscrow.toString() : null,
    minEscrowFlop: minEscrow != null ? rawToFlop(minEscrow) : null,
    maxDuration: maxDuration != null ? maxDuration.toString() : null,
    expiry: offer.expiry != null ? String(offer.expiry) : null,
    nonce: offer.nonce != null ? String(offer.nonce) : null,
    maxTurns: offer.maxTurns != null ? Number(offer.maxTurns) : null,
  };
}

export function evaluateSpotTerms({ offers = [], maxFlop } = {}) {
  const maxFlopRaw = typeof maxFlop === 'bigint' ? maxFlop : flopToRaw(maxFlop);
  const terms = (offers || []).map(publicOfferTerms).filter(Boolean);
  terms.sort((a, b) => {
    const da = BigInt(a.minEscrow || '0');
    const db = BigInt(b.minEscrow || '0');
    if (da === db) return 0;
    return da < db ? -1 : 1;
  });
  if (!terms.length) {
    return {
      ok: false,
      code: 'NO_OFFERS',
      requiredFlop: null,
      cheapest: null,
      offers: [],
      maxFlopFlop: rawToFlop(maxFlopRaw),
      message: '礦工目前沒有符合此模型的有效報價（miner offers nothing），尚未送出任何交易。',
    };
  }
  const cheapest = terms[0];
  const required = BigInt(cheapest.minEscrow);
  if (required > maxFlopRaw) {
    const req = cheapest.minEscrowFlop;
    return {
      ok: false,
      code: 'ESCROW_TOO_HIGH',
      requiredFlop: req,
      cheapest,
      offers: terms,
      maxFlopFlop: rawToFlop(maxFlopRaw),
      message: `礦工目前要求 ${req} FLOP（miner requires ${req} FLOP），超過此次 --max-flop ${rawToFlop(maxFlopRaw)}，尚未送出任何交易。`,
    };
  }
  return {
    ok: true,
    code: 'OK',
    requiredFlop: cheapest.minEscrowFlop,
    cheapest,
    offers: terms,
    maxFlopFlop: rawToFlop(maxFlopRaw),
    message: `礦工報價最低押金 ${cheapest.minEscrowFlop} FLOP，未超過 --max-flop ${rawToFlop(maxFlopRaw)}；通道 max-duration ${cheapest.maxDuration ?? 'n/a'} 區塊。`,
  };
}

function hex32(value) {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) throw new Error('model hash 必須是 32 位元組');
    return value;
  }
  const s = String(value).trim();
  if (!/^0x[\da-f]{64}$/i.test(s)) throw new Error('--model-hash 必須是 0x 開頭的 32 位元組十六進位');
  return Buffer.from(s.slice(2), 'hex');
}

function sameHex(a, b) {
  return Buffer.from(a).toString('hex') === Buffer.from(b).toString('hex');
}

export function chainText(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value.toHuman === 'function') {
    const human = value.toHuman();
    if (typeof human === 'string') return human;
  }
  if (typeof value.toUtf8 === 'function') {
    try { return value.toUtf8(); } catch {}
  }
  if (typeof value.toJSON === 'function') {
    const json = value.toJSON();
    if (typeof json === 'string') return json;
  }
  if (typeof value.toString === 'function') {
    const s = value.toString();
    if (s && s !== '[object Object]') return s;
  }
  return String(value);
}

export function modelSlugMatches(registryName, requested) {
  const name = String(registryName || '').trim();
  const req = String(requested || '').trim();
  if (!name || !req) return false;
  if (name.toLowerCase() === req.toLowerCase()) return true;
  const nameTail = name.split('/').pop().toLowerCase();
  const reqTail = req.split('/').pop().toLowerCase();
  return Boolean(nameTail && reqTail && nameTail === reqTail);
}

function chainStatus(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && !Array.isArray(value) && typeof value.toHuman !== 'function' && typeof value.toString !== 'function') {
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0];
  }
  if (typeof value.type === 'string') return value.type;
  if (typeof value.toHuman === 'function') {
    const human = value.toHuman();
    if (typeof human === 'string') return human;
    if (human && typeof human === 'object') {
      const keys = Object.keys(human);
      if (keys.length === 1) return keys[0];
    }
  }
  return chainText(value);
}

function precisionCodeFromChain(value) {
  try {
    if (value && typeof value === 'object' && value.type) return parsePrecision(value.type);
    if (value && typeof value.toHuman === 'function') return parsePrecision(value.toHuman());
    return parsePrecision(typeof value?.toString === 'function' ? value.toString() : value);
  } catch {
    return null;
  }
}

export async function resolveRegistryIdentity(api, model, { precision = null } = {}) {
  if (!api) throw new Error('缺少 API');
  if (!model) throw new Error('缺少模型 slug 或 hash');
  const modelStr = String(model).trim();
  const isHash = /^0x[\da-f]{64}$/i.test(modelStr);
  const registry = api.query.modelRegistry;
  const entries = await registry.models.entries();
  const candidates = [];
  for (const [storageKey, raw] of entries) {
    if (!raw || raw.isNone || raw.isEmpty) continue;
    const entry = typeof raw.unwrap === 'function' ? raw.unwrap() : raw;
    const human = typeof entry.toHuman === 'function' ? entry.toHuman() : null;
    const modelHash = storageKey.args?.[0]
      ? (typeof storageKey.args[0].toU8a === 'function' ? storageKey.args[0].toU8a(true) : hex32(storageKey.args[0].toHex?.() || storageKey.args[0]))
      : null;
    if (!modelHash) continue;
    const name = chainText(entry.modelName ?? entry.get?.('modelName') ?? human?.modelName);
    const slugMatch = isHash
      ? sameHex(modelHash, hex32(modelStr))
      : modelSlugMatches(name, modelStr);
    if (!slugMatch) continue;
    if (chainStatus(entry.status ?? human?.status) !== 'Verified') continue;
    const precisions = [];
    const precSource = entry.supportedPrecisions || human?.supportedPrecisions || [];
    for (const item of precSource) {
      const code = precisionCodeFromChain(item);
      if (code != null) precisions.push(code);
    }
    const chosen = precision != null
      ? precisions.filter((c) => c === precision)
      : precisions;
    for (const code of chosen) {
      candidates.push({
        requested: modelStr,
        registryModel: name,
        modelHash,
        modelHashHex: `0x${Buffer.from(modelHash).toString('hex')}`,
        precision: code,
        precisionName: PRECISION_NAMES[code] || String(code),
      });
    }
  }
  if (isHash && precision != null && !candidates.length) {
    return {
      requested: modelStr,
      registryModel: null,
      modelHash: hex32(modelStr),
      modelHashHex: modelStr,
      precision,
      precisionName: PRECISION_NAMES[precision] || String(precision),
    };
  }
  if (candidates.length === 1) return candidates[0];
  if (!candidates.length) {
    throw new Error(`鏈上模型登錄找不到已驗證的「${modelStr}」。請改用 --model-hash 與 --precision。`);
  }
  const unique = [...new Set(candidates.map((c) => `${c.modelHashHex}:${c.precision}`))];
  throw new Error(
    `模型「${modelStr}」對應到 ${unique.length} 組身分（${candidates.map((c) => `${c.registryModel} ${c.precisionName}`).join('、')}）。請指定 --precision。`,
  );
}

export async function listVerifiedSpotOffers({
  api,
  miner,
  model,
  modelHash,
  precision,
  indexerUrl,
  maxFlop,
  listOffers,
} = {}) {
  if (!miner) throw new Error('缺少礦工地址。');
  if (!indexerUrl) throw new Error('缺少報價索引（--indexer 或 FLOP_INDEXER_URL）。');
  const precisionCode = precision == null ? null : parsePrecision(precision);
  let identity;
  if (modelHash) {
    const hash = hex32(modelHash);
    if (precisionCode == null) throw new Error('提供 --model-hash 時也必須指定 --precision。');
    identity = {
      requested: String(modelHash),
      registryModel: null,
      modelHash: hash,
      modelHashHex: `0x${Buffer.from(hash).toString('hex')}`,
      precision: precisionCode,
      precisionName: PRECISION_NAMES[precisionCode] || String(precisionCode),
    };
  } else {
    identity = await resolveRegistryIdentity(api, model, { precision: precisionCode });
  }
  const discoveryBudget = flopToRaw(DEFAULT_DISCOVERY_MAX_FLOP);
  const sdkList = listOffers || (async (query) => {
    const { listDirectSessionOffers } = await import('@flop-labs/sdk');
    return listDirectSessionOffers(query);
  });
  const listing = await sdkList({
    api,
    miner,
    indexerUrl,
    maxFlop: discoveryBudget,
    modelHash: identity.modelHash,
    precision: identity.precision,
  });
  const verdict = evaluateSpotTerms({
    offers: listing?.offers || [],
    maxFlop: maxFlop ?? '0.9',
  });
  return {
    ...verdict,
    identity,
    indexerUrl: listing?.indexerUrl || indexerUrl,
    finalizedBlock: listing?.finalizedBlock != null ? String(listing.finalizedBlock) : null,
    finalizedHash: listing?.finalizedHash != null ? String(listing.finalizedHash) : null,
  };
}

export async function precheckMinerOffers(opts) {
  const result = await listVerifiedSpotOffers(opts);
  if (!result.ok) {
    const err = new Error(result.message);
    err.exitCode = 5;
    err.code = result.code;
    err.offers = result;
    throw err;
  }
  return result;
}
