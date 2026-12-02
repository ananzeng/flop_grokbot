/**
 * Wallet-direct paid inference helpers used by flop-agent.mjs.
 *
 * These cover the pieces that made a force-open session survive the slow
 * testnet RPC: a health gate before any spend, a long WebSocket request
 * timeout, persisting the session seed before forceOpen, saving the verified
 * output, and one-shot expire/timeout recovery.
 *
 * This module never prints private keys, passwords, or session seeds.
 * Callers must not log the raw intent object.
 *
 * Functions that submit extrinsics (runDurableDirectSession, expireForceOpen,
 * timeoutChannel) are not invoked by the unit tests.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

export const PLANCK = 10n ** 18n;

/** Known-working independent miner on FLOP testnet (verified 2026-12-01, 0.9 FLOP voucher at block 501,191). */
export const DEFAULT_MAX_DURATION_BLOCKS = 3600;

export const TESTNET_DIRECT_MINER = {
  miner: '5Hmtfq6pvbGLQnjmrcTuQX87anHmXKsS464Y7vAUBBJmhj9y',
  endpoint: 'https://edge-01.f.tensormesh.app',
  model: 'qwen/qwen3-8b',
  maxFlop: '0.9',
  maxTokens: 600,
  // Unset max-duration uses the CLI/SDK default: 3600 blocks (the miner's offer window).
  maxDurationBlocks: DEFAULT_MAX_DURATION_BLOCKS,
};

export const DEFAULT_RPC_HEALTH = {
  need: 3,
  maxMs: 15_000,
  giveUpMs: 30 * 60_000,
  pauseOkMs: 2_000,
  pauseFailMs: 60_000,
  requestTimeoutMs: 20_000,
};

export const DEFAULT_RPC_REQUEST_TIMEOUT_MS = 180_000;

export const SESSION_INTENT_FILE = '.session-intent.json';
export const SESSION_VERIFIED_FILE = '.session-verified.json';

const TERMINAL_SESSION_STATUSES = new Set(['settled', 'expired', 'timed_out', 'missing', 'cleared']);

export function flopToRaw(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`無效的 FLOP 數量：${value}`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`無效的 FLOP 數量：${value}`);
    value = String(value);
  }
  const s = String(value).trim();
  if (!s || s.startsWith('-')) throw new Error(`無效的 FLOP 數量：${value}`);
  if (/^\d+$/.test(s)) return BigInt(s) * PLANCK;
  const m = s.match(/^(\d+)\.(\d+)$/);
  if (!m) throw new Error(`無效的 FLOP 數量：${value}`);
  const fracDigits = m[2];
  if (fracDigits.length > 18 && /[1-9]/.test(fracDigits.slice(18))) {
    throw new Error(`FLOP 數量精度超過 18 位：${value}`);
  }
  const frac = fracDigits.slice(0, 18).padEnd(18, '0');
  return BigInt(m[1]) * PLANCK + BigInt(frac);
}

/**
 * Invert the SDK conversion: (seconds * 1000 + blockMs - 1) / blockMs == blocks.
 * Used only when the caller explicitly sets --max-duration (in blocks).
 */
export function blocksToMaxDurationSeconds(blocks, blockMs) {
  const b = BigInt(blocks);
  const ms = BigInt(blockMs);
  if (b <= 0n || ms <= 0n) throw new Error('max-duration 與區塊時間必須為正整數');
  const seconds = (b * ms - ms + 1n + 999n) / 1000n;
  if (seconds > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('max-duration 換算後的秒數超出安全整數範圍');
  return Number(seconds);
}

/** Timeout is valid only once the current block is greater than openedAt + maxDuration (blocks). */
export function timeoutReadiness({ currentBlock, openedAt, maxDuration } = {}) {
  if (currentBlock == null || openedAt == null || maxDuration == null) {
    return { ready: false, readyAfter: null, remainingBlocks: null, reason: '缺少 openedAt、max-duration 或目前區塊高度，無法判斷是否已到 timeout 時限。' };
  }
  const current = BigInt(currentBlock);
  const opened = BigInt(openedAt);
  const duration = BigInt(maxDuration);
  const readyAfter = opened + duration;
  if (current > readyAfter) {
    return { ready: true, readyAfter, remainingBlocks: 0n };
  }
  return {
    ready: false,
    readyAfter,
    remainingBlocks: readyAfter - current + 1n,
    reason: `通道已 Open，但尚未超過 openedAt + max-duration 區塊（目前 ${current}，openedAt ${opened}，max-duration ${duration} 區塊，還要再等 ${readyAfter - current + 1n} 個區塊）。尚未送出 timeout 交易。`,
  };
}

export function jsonReplacer(_key, value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  return value;
}

export function persistSecretJson(path, obj) {
  writeFileSync(path, `${JSON.stringify(obj, jsonReplacer, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function publicIntentSummary(intent) {
  if (!intent || typeof intent !== 'object') return null;
  const {
    sessionSeed: _sessionSeed,
    seed: _seed,
    ...rest
  } = intent;
  return {
    ...rest,
    hasSessionSeed: Boolean(intent.sessionSeed || intent.seed),
  };
}

export function normalizeChannelState(state) {
  if (state == null || state === '') return null;
  if (typeof state === 'string') return state;
  if (typeof state === 'object') {
    const keys = Object.keys(state);
    if (keys.length === 1) return keys[0];
  }
  return String(state);
}

export function recoveryForChannelState(state) {
  const s = normalizeChannelState(state);
  if (!s || s === 'Missing') {
    return { action: 'none', state: s || 'Missing', reason: '鏈上沒有這個通道，不必送 expire 或 timeout。' };
  }
  if (s === 'PendingAck') {
    return { action: 'expire', state: s, reason: '礦工尚未 ack（PendingAck）。可用 session expire（expireForceOpen）取回押金。' };
  }
  if (s === 'Open') {
    return { action: 'timeout', state: s, reason: '通道已 Open。若已超過 max-duration 仍無法使用，可用 session timeout 取回押金。' };
  }
  return { action: 'none', state: s, reason: `目前狀態是 ${s}，不必送 expire 或 timeout。` };
}

export function shouldOpenNewSession(persisted) {
  if (!persisted) return { ok: true };
  const status = String(persisted.status || '').toLowerCase();
  if (!status || TERMINAL_SESSION_STATUSES.has(status)) return { ok: true };
  const channel = persisted.channelId || persisted.channel || null;
  return {
    ok: false,
    channelId: channel,
    status: persisted.status,
    reason: `還有一次尚未結束的直連推論（狀態 ${persisted.status}${channel ? `，channel ${channel}` : ''}）。不會再送一次 forceOpen。請先對帳，或在礦工未 ack 時使用 session expire，通道已 Open 且超過時限時使用 session timeout。`,
  };
}

export function loadRpcHealthConfig(env = process.env) {
  const num = (key, fallback) => {
    const raw = env[key];
    if (raw == null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    need: Math.max(1, Math.trunc(num('FLOP_RPC_HEALTH_NEED', DEFAULT_RPC_HEALTH.need))),
    maxMs: num('FLOP_RPC_HEALTH_MAX_MS', DEFAULT_RPC_HEALTH.maxMs),
    giveUpMs: num('FLOP_RPC_HEALTH_GIVE_UP_MS', DEFAULT_RPC_HEALTH.giveUpMs),
    pauseOkMs: num('FLOP_RPC_HEALTH_PAUSE_OK_MS', DEFAULT_RPC_HEALTH.pauseOkMs),
    pauseFailMs: num('FLOP_RPC_HEALTH_PAUSE_FAIL_MS', DEFAULT_RPC_HEALTH.pauseFailMs),
    requestTimeoutMs: num('FLOP_RPC_HEALTH_REQUEST_MS', DEFAULT_RPC_HEALTH.requestTimeoutMs),
  };
}

export async function probeRpcHeaderWs(rpcWs, {
  timeoutMs = DEFAULT_RPC_HEALTH.requestTimeoutMs,
  now = Date.now,
} = {}) {
  if (!rpcWs) return { ok: false, ms: 0, head: null };
  const t0 = now();
  const { default: WebSocket } = await import('ws');
  return new Promise((resolve) => {
    let done = false;
    let ws;
    const finish = (ok, extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      resolve({ ok, ms: now() - t0, ...extra });
    };
    const timer = setTimeout(() => finish(false, { head: null, error: 'timeout' }), timeoutMs);
    try {
      ws = new WebSocket(rpcWs);
    } catch (err) {
      finish(false, { head: null, error: String(err?.message || err) });
      return;
    }
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'chain_getHeader', params: [] }));
    });
    ws.on('message', (data) => {
      try {
        const j = JSON.parse(data.toString());
        const raw = j?.result?.number;
        const head = raw != null ? parseInt(raw, 16) : null;
        const ok = Number.isFinite(head) && head >= 0;
        finish(ok, { head: ok ? head : null });
      } catch {
        finish(false, { head: null, error: 'bad json' });
      }
    });
    ws.on('error', () => finish(false, { head: null }));
  });
}

export async function probeRpcHeader(rpcHttp, {
  timeoutMs = DEFAULT_RPC_HEALTH.requestTimeoutMs,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  const t0 = now();
  try {
    const r = await fetchImpl(rpcHttp, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":1,"jsonrpc":"2.0","method":"chain_getHeader","params":[]}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json();
    const raw = j?.result?.number;
    const head = raw != null ? parseInt(raw, 16) : null;
    const ok = Number.isFinite(head) && head >= 0;
    return { ok, ms: now() - t0, head: ok ? head : null };
  } catch {
    return { ok: false, ms: now() - t0, head: null };
  }
}

/**
 * Wait until `need` consecutive header reads finish within maxMs each.
 * Gives up after giveUpMs without opening a channel or spending.
 */
export async function waitForRpcHealth({
  rpcHttp,
  rpcWs,
  config = DEFAULT_RPC_HEALTH,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  log = () => {},
} = {}) {
  if (!rpcHttp && !rpcWs) throw new Error('缺少 RPC HTTP 或 WebSocket 端點，無法做健康檢查。');
  const cfg = { ...DEFAULT_RPC_HEALTH, ...config };
  const deadline = now() + cfg.giveUpMs;
  let good = 0;
  const probes = [];
  const useWs = Boolean(rpcWs);
  if (useWs) log(`RPC 健康檢查走官方 WebSocket ${rpcWs}（HTTP JSON-RPC 若無回應則改走同一官方 RPC 的 WSS）。`);
  while (good < cfg.need) {
    const q = useWs
      ? await probeRpcHeaderWs(rpcWs, { timeoutMs: cfg.requestTimeoutMs, now })
      : await probeRpcHeader(rpcHttp, { timeoutMs: cfg.requestTimeoutMs, fetchImpl, now });
    const fast = q.ok && q.ms < cfg.maxMs;
    probes.push({ ...q, fast, at: now() });
    if (fast) {
      good += 1;
      log(`RPC 健康檢查通過 ${good}/${cfg.need}：${q.ms} ms，head ${q.head}`);
      if (good < cfg.need) await sleepImpl(cfg.pauseOkMs);
    } else {
      good = 0;
      log(`RPC 過慢或失敗：${q.ms} ms${q.head != null ? `，head ${q.head}` : ''}。連續計數歸零。`);
      if (now() >= deadline) {
        return { ok: false, code: 'RPC_SLOW_GAVE_UP', probes, message: `RPC 在約 ${Math.round(cfg.giveUpMs / 60000)} 分鐘內沒有連續 ${cfg.need} 次於 ${cfg.maxMs} ms 內回應，已停止，沒有開通道也沒有花錢。` };
      }
      await sleepImpl(cfg.pauseFailMs);
    }
  }
  return { ok: true, probes };
}

export function installProcessGuards(log = console.error) {
  const clip = (e) => String(e?.message ?? e).slice(0, 200);
  const onEx = (e) => log(`uncaughtException（已忽略，避免單次 WebSocket 逾時讓行程結束）：${clip(e)}`);
  const onRej = (e) => log(`unhandledRejection（已忽略，避免單次 WebSocket 逾時讓行程結束）：${clip(e)}`);
  process.on('uncaughtException', onEx);
  process.on('unhandledRejection', onRej);
  return () => {
    process.off('uncaughtException', onEx);
    process.off('unhandledRejection', onRej);
  };
}

export async function createDurableApi({
  rpcWs,
  genesisHash,
  requestTimeoutMs = DEFAULT_RPC_REQUEST_TIMEOUT_MS,
} = {}) {
  if (!rpcWs) throw new Error('缺少 RPC WebSocket 端點。');
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const provider = new WsProvider(rpcWs, 2500, {}, requestTimeoutMs);
  const api = await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: false });
  if (genesisHash) {
    const got = (await api.rpc.chain.getBlockHash(0)).toHex();
    if (got !== genesisHash) {
      await api.disconnect().catch(() => {});
      throw new Error(`創世區塊雜湊不符：預期 ${genesisHash}，實際 ${got}`);
    }
  }
  return api;
}

export function hexChannelId(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    return value.startsWith('0x') ? value : `0x${value}`;
  }
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'object' && typeof value.toHex === 'function') return value.toHex();
  return String(value);
}

async function currentBlockNumber(api) {
  const head = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(head);
  return BigInt(header.number.toString());
}

function channelFields(rec) {
  let openedAt = null;
  let maxDuration = null;
  try {
    const c = typeof rec?.unwrap === 'function' && (rec.isSome || rec.isSome === undefined) ? rec.unwrap() : rec;
    if (c?.openedAt != null) openedAt = BigInt(c.openedAt.toString());
    const sla = c?.sla;
    if (sla?.maxDuration != null) maxDuration = BigInt(sla.maxDuration.toString());
  } catch {}
  return { openedAt, maxDuration };
}

async function snapshotChannel(api, channelId) {
  const id = hexChannelId(channelId);
  let currentBlock = null;
  try { currentBlock = await currentBlockNumber(api); } catch {}
  const rec = await api.query.computeChannel.channels(id);
  if (!rec || rec.isNone || rec.isEmpty) {
    const human = typeof rec?.toHuman === 'function' ? rec.toHuman() : rec;
    if (!human) return { state: 'Missing', raw: null, currentBlock, openedAt: null, maxDuration: null };
  }
  const human = rec.toHuman ? rec.toHuman() : rec;
  if (!human) return { state: 'Missing', raw: null, currentBlock, openedAt: null, maxDuration: null };
  const fields = channelFields(rec);
  return {
    state: normalizeChannelState(human.state) || 'Missing',
    raw: human,
    currentBlock,
    openedAt: fields.openedAt,
    maxDuration: fields.maxDuration,
  };
}

async function signAndFinalize(api, pair, tx, log) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const done = (err, value) => {
      if (finished) return;
      finished = true;
      if (err) reject(err);
      else resolve(value);
    };
    tx.signAndSend(pair, ({ status, dispatchError, events, txHash }) => {
      if (dispatchError) {
        let msg = dispatchError.toString();
        if (dispatchError.isModule && api.registry?.findMetaError) {
          const meta = api.registry.findMetaError(dispatchError.asModule);
          msg = `${meta.section}.${meta.name}: ${meta.docs?.join(' ') || msg}`;
        }
        done(new Error(msg));
        return;
      }
      if (status.isInBlock) {
        log?.(`交易已入塊 ${status.asInBlock.toHex()}，tx ${txHash.toHex()}`);
      }
      if (status.isFinalized) {
        const interesting = [];
        for (const { event } of events || []) {
          if (event.section === 'computeChannel') {
            interesting.push({ method: event.method, data: event.data?.toHuman?.() });
          }
        }
        done({
          txHash: txHash.toHex(),
          blockHash: status.asFinalized.toHex(),
          events: interesting,
        });
      }
    }).catch((err) => done(err));
  });
}

/**
 * One wallet-direct paid inference via force-open.
 * Submits forceOpen once. Persists the session seed before submission.
 * Does not run from unit tests.
 */
export async function runDurableDirectSession({
  api,
  pair,
  miner,
  endpoint,
  model,
  prompt,
  maxFlop,
  maxTokens = TESTNET_DIRECT_MINER.maxTokens,
  maxDurationBlocks,
  maxDurationSeconds,
  durationSpecified = false,
  indexerUrl,
  modelHash,
  precision,
  listOffers,
  skipOfferPrecheck = false,
  intentPath,
  verifiedPath,
  log = () => {},
} = {}) {
  if (!miner || !endpoint || !model) throw new Error('session run 需要 miner、endpoint 與 model。');
  if (!skipOfferPrecheck) {
    const { precheckMinerOffers, defaultOfferIndexer } = await import('./session-offers.mjs');
    const source = indexerUrl || defaultOfferIndexer();
    if (!source) throw new Error('缺少報價索引（--indexer 或 FLOP_INDEXER_URL）。未送出任何交易。');
    const precheck = await precheckMinerOffers({
      api,
      miner,
      model,
      modelHash,
      precision,
      indexerUrl: source,
      maxFlop,
      listOffers,
    });
    log(precheck.message);
    if (precheck.cheapest?.maxDuration) {
      log(`報價通道視窗：${precheck.cheapest.maxDuration} 區塊；未指定 --max-duration 時使用官方預設 ${DEFAULT_MAX_DURATION_BLOCKS} 區塊。`);
    }
  }
  let sdkDurationSeconds = durationSpecified ? maxDurationSeconds : undefined;
  if (durationSpecified && sdkDurationSeconds == null && maxDurationBlocks != null) {
    const blockMs = BigInt(api.consts.babe.expectedBlockTime.toString());
    sdkDurationSeconds = blocksToMaxDurationSeconds(maxDurationBlocks, blockMs);
  }
  const { FlopClient, runDirectSession } = await import('@flop-labs/sdk');
  const client = FlopClient.fromApi(api, pair);
  const session = {
    api: client.api,
    signer: client.signer,
    miner,
    model,
    prompt,
    maxFlop: flopToRaw(maxFlop),
    maxTokens,
    via: 'force',
    endpoint,
    headers: {},
    onPrepared: async (intent) => {
      if (intentPath) persistSecretJson(intentPath, intent);
      log(`已在送出 forceOpen 前把 session 復原資料寫入本機檔（權限 600，不會顯示種子）。channel ${intent.channelId}`);
    },
    onVerified: async (receipt, claim) => {
      if (verifiedPath) persistSecretJson(verifiedPath, { receipt, claim });
      log('已把通過驗證的推理輸出與結算證明寫入本機檔（權限 600）。');
    },
  };
  if (sdkDurationSeconds != null) session.maxDurationSeconds = sdkDurationSeconds;
  if (indexerUrl) session.indexerUrl = indexerUrl;
  const result = await runDirectSession(session);
  return {
    ok: true,
    reply: result.reply,
    miner: result.miner,
    channelId: hexChannelId(result.channelId),
    settleTx: result.settleTx,
    cooperative: result.settlement?.cooperative,
    verifiedTurns: result.receipts?.length ?? 0,
    finishReason: result.receipts?.[0]?.finishReason,
    completionTokens: result.receipts?.[0]?.completionTokens != null
      ? result.receipts[0].completionTokens.toString()
      : null,
  };
}

/** One-shot expireForceOpen. Only valid when the channel is PendingAck. Does not retry. */
export async function expireForceOpen({ api, pair, channelId, log = () => {} } = {}) {
  const id = hexChannelId(channelId);
  if (!id) throw new Error('缺少 channel id。');
  const snap = await snapshotChannel(api, id);
  const plan = recoveryForChannelState(snap.state);
  if (plan.action !== 'expire') {
    return { ok: false, submitted: false, channelId: id, ...plan };
  }
  log(`通道 ${id} 為 PendingAck，將送出一次 expireForceOpen。`);
  const result = await signAndFinalize(api, pair, api.tx.computeChannel.expireForceOpen(id), log);
  return { ok: true, submitted: true, channelId: id, stateBefore: snap.state, ...result };
}

/** One-shot timeout. Only valid when the channel is Open. Does not retry. */
export async function timeoutChannel({ api, pair, channelId, log = () => {} } = {}) {
  const id = hexChannelId(channelId);
  if (!id) throw new Error('缺少 channel id。');
  const snap = await snapshotChannel(api, id);
  const plan = recoveryForChannelState(snap.state);
  if (plan.action !== 'timeout') {
    return { ok: false, submitted: false, channelId: id, ...plan };
  }
  const readiness = timeoutReadiness({
    currentBlock: snap.currentBlock,
    openedAt: snap.openedAt,
    maxDuration: snap.maxDuration,
  });
  if (!readiness.ready) {
    log(readiness.reason || '尚未超過 openedAt + max-duration 區塊，不送出 timeout。');
    return { ok: false, submitted: false, channelId: id, ...plan, ...readiness };
  }
  log(`通道 ${id} 為 Open，目前區塊已超過 openedAt ${snap.openedAt} + max-duration ${snap.maxDuration} 區塊，將送出一次 timeout。`);
  const result = await signAndFinalize(api, pair, api.tx.computeChannel.timeout(id), log);
  return { ok: true, submitted: true, channelId: id, stateBefore: snap.state, ...result };
}

export function readSecretJson(path) {
  if (!path || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export { snapshotChannel };
