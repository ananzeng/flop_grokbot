#!/usr/bin/env node
/**
 * FLOP agent helper — wallet, faucet, gateway enrollment, one inference, status.
 * Testnet can also run one wallet-direct paid inference (session run --via force)
 * when the gateway has no wallet enrollment. Secrets are never printed.
 * Official Devnet and Testnet endpoints are built in (both from official docs);
 * mainnet URLs must come from environment variables.
 */
import { spawnSync } from 'node:child_process';
import { spawnWithTimeout, DEFAULT_SIGKILL_GRACE_MS } from './spawn-timeout.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import {
  loadRetryConfig,
  classifyHttp,
  withRetry,
  RetryableError,
  RetryStopError,
  isAbortError,
  installSignalHandlers,
  extractRetryAfterMs,
  shouldRetryKind,
  sleepWithAbort,
  classifyReceiptState,
  computeBackoffMs,
} from './retry.mjs';
import {
  TESTNET_DIRECT_MINER,
  DEFAULT_MAX_DURATION_BLOCKS,
  DEFAULT_RPC_REQUEST_TIMEOUT_MS,
  SESSION_INTENT_FILE,
  SESSION_VERIFIED_FILE,
  publicIntentSummary,
  recoveryForChannelState,
  loadRpcHealthConfig,
  waitForRpcHealth,
  installProcessGuards,
  createDurableApi,
  hexChannelId,
  runDurableDirectSession,
  expireForceOpen,
  timeoutChannel,
  readSecretJson,
  snapshotChannel,
} from './durable-session.mjs';
import {
  parseFundLoopOptions,
  parseFlopCliJson,
  describeFaucetLimits,
  runFaucetClaimLoop,
} from './faucet-claim.mjs';
import { defaultOfferIndexer } from './session-offers.mjs';

const require = createRequire(import.meta.url);
const ROOT = dirname(fileURLToPath(import.meta.url));
const TZ = 'Asia/Taipei';
const TIME_LABEL = '台北時間 (UTC+8)';

let abortController = new AbortController();
function getAbortSignal() {
  return abortController.signal;
}
function retryCfg() {
  return loadRetryConfig();
}
function retryOpts(logAttempts = 'on-retry') {
  return { config: retryCfg(), signal: getAbortSignal(), log, nowTaipei, logAttempts };
}
function logRetrySettings() {
  const c = retryCfg();
  const max = c.max === 0 ? '不限次數（RETRY_MAX=0）' : `${c.max} 次`;
  log(`重試設定：最多 ${max}，起始間隔 ${c.baseMs} ms，上限 ${c.maxMs} ms，jitter=${c.jitter ? '開' : '關'}。暫時失敗會自動重試並遵守 Retry-After；確定無法進行的錯誤會停止。按 Ctrl-C 可結束。`);
}

const SECRET_KEY_RE = /^(key|api_key|apikey|authorization|bearer|token|mnemonic|secret|seed|privatekey|private_key|password|signature|secreturi|secret_uri)$/i;

const OFFICIAL_DOCS = {
  officialLinks: 'https://docs.flop.network/docs/official-links',
  timeline: 'https://docs.flop.network/docs/testnet-and-timeline',
  integration: 'https://docs.flop.network/docs/agent-integration',
  onboarding: 'https://docs.flop.network/docs/agent-onboarding',
  llms: 'https://flop.network/llms.txt',
  issue6: 'https://github.com/flop-labs/network/issues/6',
};

const DEVNET = {
  network: 'devnet',
  apiUrl: 'https://api.flop.network/v1',
  healthUrl: 'https://api.flop.network/health',
  faucetUrl: 'https://faucet.flop.network',
  rpcHttp: 'https://rpc.devnet.flop.network',
  explorerUrl: 'https://explorer.devnet.flop.network',
  indexerUrl: 'https://explorer.devnet.flop.network',
  explorerTxPath: '/transactions',
  explorerBlockPath: '/blocks',
  explorerAccountPath: '/account',
  ss58Format: 42,
  source: 'official docs / flop.network/llms.txt',
};

// Official Testnet endpoints (docs.flop.network/docs/network-testnet, official-links,
// flop.network/llms.txt, faucet /chain, gateway /health). Genesis is pinned: the RPC must
// report it for block 0 before anything is signed.
const TESTNET = {
  network: 'testnet',
  apiUrl: 'https://gateway.testnet.flop.network/v1',
  healthUrl: 'https://gateway.testnet.flop.network/health',
  faucetUrl: 'https://faucet.flop.network',
  rpcHttp: 'https://testnet.flop.network',
  rpcWs: 'wss://testnet.flop.network',
  explorerUrl: 'https://testnet.flopscan.io',
  indexerUrl: 'https://mailbox.testnet.flop.network',
  explorerTxPath: '/transactions',
  explorerBlockPath: '/blocks',
  explorerAccountPath: '/account',
  ss58Format: 42,
  genesisHash: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800',
  source: 'official docs / flop.network/llms.txt (Testnet)',
};

function nowTaipei(input) {
  const d = input instanceof Date ? input : (input != null && input !== '' ? new Date(input) : new Date());
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')} ${TIME_LABEL}`;
}

function msToTaipei(ms) {
  if (ms == null || ms === '') return null;
  const n = Number(ms);
  if (!Number.isFinite(n)) return String(ms);
  const d = n > 1e12 ? n : n * 1000;
  return nowTaipei(new Date(d));
}

function log(msg) {
  console.log(`[${nowTaipei()}] ${msg}`);
}

function fail(message, code = 1, extra) {
  console.error(`[${nowTaipei()}] 錯誤：${message}`);
  if (extra !== undefined) {
    console.error(typeof extra === 'string' ? extra : JSON.stringify(redact(extra), null, 2));
  }
  process.exit(code);
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lk = k.toLowerCase();
      if (SECRET_KEY_RE.test(k) || lk.includes('secret') || lk.includes('private') || lk.includes('mnemonic') || lk.includes('bearer') || lk === 'key' || lk.endsWith('_key')) {
        out[k] = '[已隱藏]';
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return value;
}

function chmod600(path) {
  try { chmodSync(path, 0o600); } catch {}
}

function writeSecretFile(path, data) {
  writeFileSync(path, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmod600(path);
}

function writePublicFile(path, data) {
  writeFileSync(path, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      args._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const body = a.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        args.flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          args.flags[body] = next;
          i++;
        } else {
          args.flags[body] = true;
        }
      }
    } else if (a.startsWith('-') && a.length > 1 && a !== '-') {
      args.flags[a.slice(1)] = true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

function usage() {
  return `FLOP 代理腳本：建立／重用一個測試錢包、領測試幣、註冊閘道、只發一次推論、查詢結算。

用法：
  ./flop_agent.sh --dir <錢包目錄> <指令> [選項]
  node flop-agent.mjs --dir <錢包目錄> <指令> [選項]

指令：
  wallet create    在目錄內新建一個 sr25519（SS58 前綴 42）錢包。若已有 keystore 會拒絕另建。
  wallet           顯示現有錢包公開地址（不建立新的）。
  fund             devnet：向官方匿名水龍頭申請 25 FLOP；testnet：簽名領 10 FLOP（餘額已滿 1 FLOP 或已領過則跳過，避免 24 小時冷卻）。加 --force 可忽略此跳過；再加 --every 5 --max-hours 6 則按此間隔重試，直到到帳、被拒絕、被限流，或達到時限。佇列已滿／沒送到水龍頭時，等候後改簽較高的新 nonce；結果不明時仍用同一 nonce 對帳。
  enroll           先等到閘道 /health 通過，再簽 challenge 並註冊。已有可用憑證則跳過。不會發推論。
  infer            用已註冊的閘道額度發恰好一次短推論，並等待收據結算。已送出但結果不明時，先查收據，不會盲目重送。加 --via force 則改走錢包直連（同 session run）。
  session run      對獨立礦工做恰好一次錢包直連付費推理（via=force）。先做 RPC 健康檢查，再用 session offers 讀礦工報價；報價不足或最低押金超過 --max-flop 則中止、不送交易。通過後才開通道；forceOpen 只送一次。
  session offers   不需要錢包，讀礦工已簽名的現貨報價（官方 listDirectSessionOffers）。
  session expire   若通道停在 PendingAck（礦工未 ack），送一次 expireForceOpen 取回押金。
  session timeout  若通道已 Open 且目前區塊已超過 openedAt + max-duration（單位是區塊），送一次 timeout 取回押金。
  status           顯示餘額、閘道健康、額度（若已註冊）、直連 session 與 voucher。
  all              依序：重用或建立錢包 → 領水 →（devnet：註冊與閘道推論；testnet 無閘道憑證時改為 session run）→ 狀態。暫時失敗會自動重試；直連 forceOpen 不會重試。
  help             顯示這段說明。

常用選項：
  --dir <路徑>         錢包與密鑰目錄（也可用環境變數 FLOP_DIR）
  --network <名稱>     預設 devnet；testnet 已內建官方端點（見 README）。mainnet 尚未發行。
  --keystore <路徑>    既有加密 keystore（預設為目錄內 wallet.keystore.json）
  --prompt <文字>      infer／session run 的提示
  --timeout-ms <毫秒>  HTTP 逾時，預設 30000；閘道推論請求預設 120000
  --via force          session run／infer 走錢包直連 force-open（測試網目前可用的路徑）
  --miner <SS58>       直連礦工地址（測試網預設為已驗證的 tensormesh 礦工）
  --endpoint <URL>     礦工推論端點
  --model <slug>       推論模型；直連時測試網預設 qwen/qwen3-8b
  --max-flop <數量>    直連押金上限，測試網預設 0.9
  --max-tokens <n>     直連輸出 token 上限，預設 600
  --max-duration <區塊> 直連通道最長時間，單位是區塊；未指定時用官方預設 3600 區塊（礦工報價視窗）。timeout 在 openedAt + max-duration 區塊之後才有效。
  --indexer <URL>      簽名報價索引（也可用 FLOP_INDEXER_URL；測試網預設 https://mailbox.testnet.flop.network）
  --model-hash <0x…>   session offers：直接指定 32 位元組模型雜湊（配合 --precision）
  --precision <0-5>    session offers：模型精度（FP32=0 … Mixed=5）
  --channel <0x…>      session expire／timeout 要處理的 channel id（預設用本機上次留下的）
  --force              fund：即使餘額已滿 1 FLOP 仍向水龍頭申請
  --every <秒>         fund：按此間隔重試；預設 5。佇列已滿時等候後改簽較高 nonce；結果不明時仍用同一 nonce 對帳。
  --max-hours <小時>   fund：迴圈最長時間，預設 6；到時仍未到帳會停止並保留 nonce
  --status-file <路徑> fund 迴圈把公開狀態寫成 JSON（不含密鑰）
  --json               session offers：輸出 JSON


重試（預設會一直重試暫時失敗，直到成功或 Ctrl-C）：
  RETRY_MAX=0          最多重試次數，0 或不設表示不限次數
  RETRY_BASE_MS=2000   起始等候（毫秒），之後指數退避
  RETRY_MAX_MS=60000   退避上限（毫秒）；若伺服器回 Retry-After 更長，會改等那個時間
  RETRY_JITTER=1       是否加隨機抖動（1/0）
  INFER_CONFIRM_MS=600000  推論已送出但沒有收據時，要等多久（毫秒）才視為未被接受；未被接受才可用同一個 Idempotency-Key 再送

環境變數與測試網占位請見 config.example.env 與 README.md。
官方文件：${OFFICIAL_DOCS.integration}
`;
}

function loadNetwork(name) {
  const network = (name || process.env.FLOP_NETWORK || 'devnet').toLowerCase();
  if (network === 'devnet') {
    return {
      ...DEVNET,
      apiUrl: process.env.FLOP_API_URL || DEVNET.apiUrl,
      healthUrl: process.env.FLOP_HEALTH_URL || DEVNET.healthUrl,
      faucetUrl: process.env.FLOP_FAUCET_URL || DEVNET.faucetUrl,
      rpcHttp: process.env.FLOP_RPC_HTTP || DEVNET.rpcHttp,
      rpcWs: process.env.FLOP_RPC_WS || DEVNET.rpcWs || null,
      explorerUrl: (process.env.FLOP_EXPLORER_URL || DEVNET.explorerUrl).replace(/\/$/, ''),
      indexerUrl: (process.env.FLOP_INDEXER_URL || DEVNET.indexerUrl).replace(/\/$/, ''),
      explorerTxPath: process.env.FLOP_EXPLORER_TX_PATH || DEVNET.explorerTxPath,
      explorerBlockPath: process.env.FLOP_EXPLORER_BLOCK_PATH || DEVNET.explorerBlockPath,
      explorerAccountPath: process.env.FLOP_EXPLORER_ACCOUNT_PATH || DEVNET.explorerAccountPath,
    };
  }
  if (network === 'testnet') {
    return {
      ...TESTNET,
      apiUrl: process.env.FLOP_API_URL || TESTNET.apiUrl,
      healthUrl: process.env.FLOP_HEALTH_URL || TESTNET.healthUrl,
      faucetUrl: process.env.FLOP_FAUCET_URL || TESTNET.faucetUrl,
      rpcHttp: process.env.FLOP_RPC_HTTP || TESTNET.rpcHttp,
      rpcWs: process.env.FLOP_RPC_WS || TESTNET.rpcWs,
      explorerUrl: (process.env.FLOP_EXPLORER_URL || TESTNET.explorerUrl).replace(/\/$/, ''),
      indexerUrl: (process.env.FLOP_INDEXER_URL || TESTNET.indexerUrl).replace(/\/$/, ''),
      explorerTxPath: process.env.FLOP_EXPLORER_TX_PATH || TESTNET.explorerTxPath,
      explorerBlockPath: process.env.FLOP_EXPLORER_BLOCK_PATH || TESTNET.explorerBlockPath,
      explorerAccountPath: process.env.FLOP_EXPLORER_ACCOUNT_PATH || TESTNET.explorerAccountPath,
    };
  }
  if (network === 'mainnet') {
    const apiUrl = process.env.FLOP_API_URL;
    const faucetUrl = process.env.FLOP_FAUCET_URL;
    const rpcHttp = process.env.FLOP_RPC_HTTP;
    const explorerUrl = process.env.FLOP_EXPLORER_URL;
    const missing = [
      !apiUrl && 'FLOP_API_URL',
      !faucetUrl && 'FLOP_FAUCET_URL',
      !rpcHttp && 'FLOP_RPC_HTTP',
      !explorerUrl && 'FLOP_EXPLORER_URL',
    ].filter(Boolean);
    if (missing.length) {
      fail(
        `網路「${network}」的官方端點尚未寫入腳本，也不會自行猜測。請先從官方文件填環境變數：${missing.join('、')}。\n` +
          `參考：${OFFICIAL_DOCS.officialLinks}\n` +
          `${OFFICIAL_DOCS.timeline}\n` +
          `${OFFICIAL_DOCS.llms}\n` +
          `${OFFICIAL_DOCS.integration}`,
        8,
      );
    }
    return {
      network,
      apiUrl,
      healthUrl: process.env.FLOP_HEALTH_URL || `${apiUrl.replace(/\/v1\/?$/, '')}/health`,
      faucetUrl,
      rpcHttp,
      rpcWs: process.env.FLOP_RPC_WS || null,
      explorerUrl: explorerUrl.replace(/\/$/, ''),
      explorerTxPath: process.env.FLOP_EXPLORER_TX_PATH || '/transactions',
      explorerBlockPath: process.env.FLOP_EXPLORER_BLOCK_PATH || '/blocks',
      explorerAccountPath: process.env.FLOP_EXPLORER_ACCOUNT_PATH || '/account',
      ss58Format: 42,
      source: 'environment variables (must come from official docs)',
    };
  }
  fail(`不支援的網路：${network}。請用 devnet，或在官方公布後用 testnet 並自行填入官方網址。`, 8);
}

function explorerAccountUrl(net, addr) {
  return `${net.explorerUrl}${net.explorerAccountPath}/${addr}`;
}
function explorerTxUrl(net, hash) {
  return `${net.explorerUrl}${net.explorerTxPath}/${hash}`;
}
function explorerBlockUrl(net, hash) {
  return `${net.explorerUrl}${net.explorerBlockPath}/${hash}`;
}

function pathsFromFlags(flags, net) {
  const dirRaw = flags.dir || process.env.FLOP_DIR;
  if (!dirRaw) {
    fail('請用 --dir <目錄> 或環境變數 FLOP_DIR 指定錢包目錄。同一個目錄在一次流程中只使用一個錢包。', 7);
  }
  const dir = resolve(dirRaw);
  const keystore = resolve(flags.keystore || process.env.FLOP_KEYSTORE || join(dir, 'wallet.keystore.json'));
  const passwordFile = resolve(flags['password-file'] || process.env.FLOP_PASSWORD_FILE || join(dir, '.keystore-password'));
  const gatewayKey = resolve(process.env.FLOP_GATEWAY_KEY_FILE || join(dir, 'gateway-key'));
  const legacyKey = join(dir, 'devnet-gateway-key');
  const stateFile = join(dir, 'flop-agent-state.json');
  return { dir, keystore, passwordFile, gatewayKey, legacyKey, stateFile, net };
}

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
}

function loadState(stateFile) {
  if (!existsSync(stateFile)) return {};
  try { return readJson(stateFile); } catch { return {}; }
}

function saveState(stateFile, patch) {
  const cur = loadState(stateFile);
  const next = { ...cur, ...patch, updatedAt: nowTaipei() };
  delete next.key;
  delete next.bearer;
  delete next.password;
  delete next.mnemonic;
  writePublicFile(stateFile, next);
  return next;
}

function flopBin() {
  const local = join(ROOT, 'node_modules', '.bin', 'flop');
  if (existsSync(local)) return local;
  fail(`找不到 @flop-labs/cli。請先在 ${ROOT} 執行 npm install（需要 0.7.2 或更新）。`, 7);
}

function runFlop(args, { env = {}, secretLog, timeout } = {}) {
  const bin = flopBin();
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    cwd: ROOT,
    timeout: timeout || undefined,
    maxBuffer: 8 * 1024 * 1024,
    killSignal: 'SIGTERM',
  });
  if (secretLog) {
    writeSecretFile(secretLog, `exit=${res.status}\nstdout:\n${res.stdout || ''}\nstderr:\n${res.stderr || ''}\n`);
  }
  return res;
}

/**
 * Async CLI spawn for paths that must not hang. On timeout or abort: SIGTERM,
 * then SIGKILL a few seconds later, including the process group when possible.
 */
async function runFlopAsync(args, { env = {}, secretLog, timeout, signal, killGraceMs } = {}) {
  const bin = flopBin();
  const res = await spawnWithTimeout(bin, args, {
    env: { ...process.env, ...env },
    cwd: ROOT,
    timeout: timeout || 0,
    signal,
    killGraceMs: killGraceMs ?? DEFAULT_SIGKILL_GRACE_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (secretLog) {
    writeSecretFile(secretLog, `exit=${res.status}\nstdout:\n${res.stdout || ''}\nstderr:\n${res.stderr || ''}\n`);
  }
  return res;
}

async function http(method, url, { headers = {}, body, timeoutMs = 30_000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      signal: ac.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    const hdrs = Object.fromEntries(res.headers);
    return { status: res.status, ok: res.ok, headers: hdrs, text, json };
  } catch (err) {
    const name = err?.name || 'Error';
    const msg = err?.message || String(err);
    if (name === 'AbortError' || /aborted|timeout/i.test(msg)) {
      return { status: 0, ok: false, headers: {}, text: '', json: null, error: 'timeout', message: `請求逾時（${timeoutMs} ms）：${url}` };
    }
    return { status: 0, ok: false, headers: {}, text: '', json: null, error: name, message: msg };
  } finally {
    clearTimeout(t);
  }
}

function describeHttpError(res) {
  const retryAfter = res.headers?.['retry-after'] || res.headers?.['Retry-After'] || res.json?.retryAfterSeconds || res.json?.retry_after || null;
  const code = res.json?.error || res.json?.reason || null;
  const message = res.json?.message || (typeof res.json?.error === 'string' ? res.json.error : null);
  const status = res.status;
  const parts = [];
  if (status) parts.push(`HTTP ${status}`);
  if (res.error === 'timeout') parts.push('逾時');
  if (status === 524) parts.push('524（通常是 Cloudflare 逾時，閘道或礦工沒在時限內回應）');
  if (status === 429) parts.push('429（請勿緊密重試；若有 Retry-After，請等到時間再試同一個錢包）');
  if (status === 503) parts.push('503');
  if (code) parts.push(`錯誤碼 ${code}`);
  if (message) parts.push(message);
  else if (res.message) parts.push(res.message);
  else if (res.text) parts.push(res.text.slice(0, 400));
  if (retryAfter) parts.push(`Retry-After: ${retryAfter}`);
  return { text: parts.join('；'), code, retryAfter, status, body: redact(res.json) || null };
}

function explainKnownError(code, status) {
  const map = {
    wallet_enrollment_cap_reached: `閘道新錢包註冊的共享 24 小時滾動名額已滿。請稍後用同一個錢包再試，不要另開新錢包。說明：${OFFICIAL_DOCS.onboarding}`,
    wallet_enrollment_unavailable: '閘道註冊服務暫時不可用（不是名額已滿）。請稍後再用同一個錢包重試。',
    wallet_unfunded: '閘道認為此帳戶已定案的可用餘額低於註冊門檻（預設至少 1 FLOP）。請先跑 fund 與 status，核對瀏覽器與 finalized 餘額；若鏈上已有 25 FLOP 仍出現此錯，通常是閘道尚未看齊鏈或 /health 不健康。',
    devnet_allowance_exhausted: '閘道額度已用完。重新註冊只會換發 bearer，不會恢復額度。',
    no_live_offers: '閘道 catalog 目前沒有 live offer，公開推論可能無法進行。',
  };
  if (code && map[code]) return map[code];
  if (status === 524) return '這通常是邊緣逾時，不代表交易一定失敗；可用 status 查收據，不要立刻重送付費推論。';
  if (status === 429) return '請求過於頻繁。腳本會遵守 Retry-After 後再以同一個錢包重試，不會改開新錢包。';
  return null;
}

function flopFromRaw(raw) {
  if (raw == null || raw === '') return null;
  try {
    let n;
    if (typeof raw === 'bigint') n = raw;
    else if (typeof raw === 'number') n = BigInt(Math.trunc(raw));
    else {
      const s = String(raw).replace(/,/g, '').trim();
      n = s.startsWith('0x') || s.startsWith('0X') ? BigInt(s) : BigInt(s);
    }
    const whole = n / 10n ** 18n;
    const frac = n % 10n ** 18n;
    if (frac === 0n) return whole.toString();
    return `${whole}.${frac.toString().padStart(18, '0').replace(/0+$/, '')}`;
  } catch {
    return String(raw);
  }
}

async function explorerAccount(net, addr) {
  return http('GET', `${net.explorerUrl}/api/accounts/${addr}`, { timeoutMs: 20_000 });
}

async function lookupTx(net, hash) {
  const res = await http('GET', `${net.explorerUrl}/api/transactions/${hash}`, { timeoutMs: 20_000 });
  if (!res.ok || !res.json) return { tx: null, block: null, res };
  const tx = res.json;
  let block = null;
  if (tx.blockHash) {
    const b = await http('GET', `${net.explorerUrl}/api/blocks/${tx.blockHash}`, { timeoutMs: 20_000 });
    if (b.ok && b.json) block = b.json;
  }
  return { tx, block, res };
}

function printChainItem(net, { title, txHash, blockHash, blockNumber, timestamp }) {
  log(title);
  if (txHash) log(`  交易：${explorerTxUrl(net, txHash)}`);
  if (blockHash) {
    const num = blockNumber != null ? `（區塊 ${blockNumber}）` : '';
    log(`  區塊${num}：${explorerBlockUrl(net, blockHash)}`);
  }
  if (timestamp) log(`  鏈上時間：${msToTaipei(timestamp)}`);
}

async function printTxUrls(net, txHash) {
  if (!txHash) return null;
  const { tx, block } = await lookupTx(net, txHash);
  printChainItem(net, {
    title: `鏈上紀錄已找到。`,
    txHash,
    blockHash: block?.hash || tx?.blockHash,
    blockNumber: block?.number ?? tx?.blockNumber,
    timestamp: block?.timestamp ?? tx?.timestamp,
  });
  return { tx, block };
}

function inspectKeystore(ctx) {
  if (!existsSync(ctx.keystore)) return null;
  const res = runFlop(['keys', 'inspect', '--json', ctx.keystore]);
  if (res.status !== 0) {
    fail(`無法讀取 keystore 公開資訊（私鑰不會顯示）。CLI 結束碼 ${res.status}。`, 7, redact({ stderr: (res.stderr || '').slice(0, 400) }));
  }
  let json;
  try { json = JSON.parse(res.stdout); } catch {
    fail('keystore 公開資訊不是 JSON。', 7);
  }
  const checked = redact(json);
  if (!checked.address) fail('keystore 公開資訊沒有地址。', 7);
  return checked;
}

function requireWallet(ctx) {
  const info = inspectKeystore(ctx);
  if (!info) fail(`目錄裡還沒有錢包：${ctx.keystore}。請先執行 wallet create，或用 --keystore 指向既有檔案。`, 7);
  return info;
}

function readPassword(ctx) {
  if (!existsSync(ctx.passwordFile)) fail(`找不到密碼檔：${ctx.passwordFile}`, 7);
  const password = readFileSync(ctx.passwordFile, 'utf8').replace(/\n$/, '');
  if (!password) fail('密碼檔是空的。', 7);
  return password;
}

function resolveGatewayKeyPath(ctx) {
  if (existsSync(ctx.gatewayKey)) return ctx.gatewayKey;
  if (existsSync(ctx.legacyKey)) return ctx.legacyKey;
  return ctx.gatewayKey;
}

function readGatewayKey(ctx) {
  const path = resolveGatewayKeyPath(ctx);
  if (!existsSync(path)) return null;
  const key = readFileSync(path, 'utf8').trim();
  return key || null;
}

async function loadSigner(ctx) {
  const { Keyring } = require('@polkadot/keyring');
  const { cryptoWaitReady } = require('@polkadot/util-crypto');
  await cryptoWaitReady();
  const info = requireWallet(ctx);
  const password = readPassword(ctx);
  const keystore = readJson(ctx.keystore);
  const keyring = new Keyring({ type: 'sr25519', ss58Format: ctx.net.ss58Format || 42 });
  const pair = keyring.addFromJson(keystore);
  pair.unlock(password);
  if (pair.address !== info.address) fail('keystore 解鎖後的地址與公開地址不符。', 7);
  return { pair, info };
}

async function getHealth(net, timeoutMs = 25_000) {
  const res = await http('GET', net.healthUrl, { timeoutMs });
  return res;
}

function healthIsOk(res) {
  return res.ok && res.json?.status === 'ok';
}

function healthSummary(res) {
  const j = res.json || {};
  const cat = j.dependencies?.catalog;
  return {
    http: res.status,
    status: j.status || (res.error === 'timeout' ? 'timeout' : 'unknown'),
    connected: j.connected,
    catalog: cat || null,
    settlement: j.dependencies?.settlement || null,
    network: j.network || null,
    error: res.error || null,
    message: res.message || null,
  };
}

async function waitForHealth(net, action) {
  return withRetry(`閘道健康檢查（${action}）`, async () => {
    const health = await getHealth(net);
    const cls = classifyHttp(health, { context: 'health' });
    if (cls.kind === 'ok' && healthIsOk(health)) {
      log(`閘道 /health 正常：${JSON.stringify(healthSummary(health))}`);
      return health;
    }
    const sum = healthSummary(health);
    const d = describeHttpError(health);
    throw new RetryableError(
      `閘道尚未就緒，還不能${action}：HTTP ${sum.http || 0}，status=${sum.status}，catalog=${JSON.stringify(redact(sum.catalog) || null)}；${d.text}`,
      { retryAfterMs: cls.retryAfterMs, extra: sum, code: cls.code },
    );
  }, retryOpts('always'));
}

async function httpRetry(label, context, method, url, opts) {
  return withRetry(label, async () => {
    const res = await http(method, url, opts);
    const cls = classifyHttp(res, { context });
    if (cls.kind === 'ok') return res;
    if (cls.kind === 'skip') {
      res.classify = cls;
      return res;
    }
    const d = describeHttpError(res);
    if (cls.kind === 'permanent' || cls.kind === 'stop') {
      throw new RetryStopError(`${label}失敗：${d.text}`, { extra: d.body, code: cls.code, exitCode: 1 });
    }
    throw new RetryableError(d.text, { retryAfterMs: cls.retryAfterMs, extra: d.body, code: cls.code });
  }, retryOpts('on-retry'));
}

async function cmdWallet(ctx, sub) {
  ensureDir(ctx.dir);
  if (sub === 'create' || sub === 'new') {
    if (existsSync(ctx.keystore)) {
      const info = inspectKeystore(ctx);
      fail(
        `此目錄已經有錢包 ${info.address}，拒絕再建立另一個。一次流程只用一個錢包。若要新建，請改用空的 --dir。現有帳戶：${explorerAccountUrl(ctx.net, info.address)}`,
        7,
      );
    }
    log('正在建立新的 sr25519 測試錢包（加密 keystore，不會印出私鑰或助記詞）…');
    if (!existsSync(ctx.passwordFile)) {
      const { randomBytes } = await import('node:crypto');
      writeSecretFile(ctx.passwordFile, randomBytes(36).toString('base64') + '\n');
    } else {
      chmod600(ctx.passwordFile);
    }
    const password = readPassword(ctx);
    const res = runFlop([
      'keys', 'generate',
      '--name', 'flop-agent',
      '--type', 'sr25519',
      '--out', ctx.keystore,
      '--password-env', 'FLOP_KEY_PASSWORD',
      '--json',
    ], {
      env: { FLOP_KEY_PASSWORD: password },
      secretLog: join(ctx.dir, '.generate-wallet.log'),
    });
    chmod600(ctx.keystore);
    if (res.status !== 0) fail(`建立錢包失敗，CLI 結束碼 ${res.status}。詳細記錄只寫在目錄內的隱藏檔，不會印出。`, 7);
    const info = inspectKeystore(ctx);
    let publicKeyHex = null;
    try {
      const { decodeAddress, cryptoWaitReady } = require('@polkadot/util-crypto');
      const { u8aToHex } = require('@polkadot/util');
      await cryptoWaitReady();
      publicKeyHex = u8aToHex(decodeAddress(info.address));
    } catch {}
    const pub = {
      network: ctx.net.network,
      ss58Format: ctx.net.ss58Format,
      wallet: { ss58: info.address, type: 'sr25519', publicKeyHex, keystore: ctx.keystore },
    };
    writePublicFile(join(ctx.dir, 'public.json'), pub);
    saveState(ctx.stateFile, { address: info.address, publicKeyHex, network: ctx.net.network });
    log(`已建立錢包。SS58：${info.address}`);
    if (publicKeyHex) log(`公鑰 0x：${publicKeyHex}`);
    log(`keystore：${ctx.keystore}（權限 600）`);
    log(`瀏覽器帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
    log('私鑰、助記詞與密碼只存在本機檔案，不會顯示。請自行備份目錄並妥善保管。');
    return info;
  }
  const info = requireWallet(ctx);
  log(`現有錢包 SS58：${info.address}`);
  log(`瀏覽器帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  return info;
}


function sessionPaths(ctx) {
  return {
    intent: join(ctx.dir, SESSION_INTENT_FILE),
    verified: join(ctx.dir, SESSION_VERIFIED_FILE),
  };
}

async function fetchVouchers(net, addr) {
  return http('GET', `${net.explorerUrl}/api/accounts/${addr}/vouchers`, { timeoutMs: 20_000 });
}

function summarizeVouchers(json) {
  if (json == null) return { count: 0, list: [] };
  const list = Array.isArray(json) ? json
    : Array.isArray(json.data) ? json.data
    : Array.isArray(json.vouchers) ? json.vouchers
    : [json];
  return { count: list.length, list };
}

async function cmdStatus(ctx, { quietHealth = false } = {}) {
  const info = inspectKeystore(ctx);
  if (!info) {
    log('此目錄還沒有錢包。');
    const health = await getHealth(ctx.net);
    log(`閘道 /health：HTTP ${health.status || 0}，${JSON.stringify(healthSummary(health))}`);
    return { health };
  }
  log(`網路：${ctx.net.network}（端點來源：${ctx.net.source}）`);
  log(`錢包 SS58：${info.address}`);
  log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);

  const acc = await explorerAccount(ctx.net, info.address);
  let balanceFlop = null;
  if (acc.ok && acc.json) {
    const raw = acc.json.balance ?? acc.json.free;
    balanceFlop = flopFromRaw(raw);
    log(`瀏覽器餘額：${balanceFlop} FLOP（nonce ${acc.json.nonce}，txCount ${acc.json.txCount ?? 'n/a'}）`);
  } else {
    log(`無法讀取瀏覽器帳戶 API：${describeHttpError(acc).text}`);
  }

  const state = loadState(ctx.stateFile);
  if (state.lastFaucetTx) {
    printChainItem(ctx.net, {
      title: '最近一次水龍頭交易：',
      txHash: state.lastFaucetTx,
      blockHash: state.lastFaucetBlock,
      blockNumber: state.lastFaucetBlockNumber,
      timestamp: state.lastFaucetTimestamp,
    });
  }

  const health = await getHealth(ctx.net);
  const sum = healthSummary(health);
  if (healthIsOk(health)) log(`閘道 /health：正常（HTTP ${health.status}，status=ok）。`);
  else log(`閘道 /health：不健康。HTTP ${sum.http || 0}，status=${sum.status}，connected=${sum.connected}，catalog=${JSON.stringify(redact(sum.catalog))}${sum.message ? `，${sum.message}` : ''}`);

  const models = await http('GET', `${ctx.net.apiUrl}/models`, { timeoutMs: 20_000 });
  if (models.ok && models.json) {
    const list = models.json.data || (Array.isArray(models.json) ? models.json : []);
    const total = models.json.total_count ?? list.length;
    log(`閘道模型目錄：${total} 筆`);
    for (const m of list.slice(0, 8)) {
      const cap = m['x-flop']?.capacity_tpm;
      log(`  - ${m.id}${cap != null ? `（capacity_tpm ${cap}）` : ''}`);
    }
  } else {
    log(`無法列出閘道模型：${describeHttpError(models).text}`);
  }

  const offers = await http('GET', `${ctx.net.explorerUrl}/api/session-offers`, { timeoutMs: 20_000 });
  if (offers.ok && offers.json) {
    const rows = offers.json.data || [];
    const total = offers.json.pagination?.total ?? rows.length;
    const withVenue = rows.filter((r) => r.venue).length;
    log(`瀏覽器 session-offers：${total} 筆，其中 venue 已驗證／有值：${rows.filter((r) => r.venueVerified).length}／${withVenue}`);
  }

  const keyPath = resolveGatewayKeyPath(ctx);
  if (existsSync(keyPath)) {
    log(`已找到本機閘道憑證檔（內容不顯示）：${keyPath}`);
    const key = readGatewayKey(ctx);
    const me = await http('GET', `${ctx.net.apiUrl}/keys/me`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      timeoutMs: 20_000,
    });
    if (me.ok && me.json) {
      log(`閘道額度 remaining_quota：${me.json.remaining_quota}`);
      if (me.json.expires_at) log(`額度到期：${msToTaipei(me.json.expires_at)}`);
      if (me.json.scope?.models || me.json.model) log(`模型範圍：${JSON.stringify(redact(me.json.scope || { model: me.json.model }))}`);
      const exp = Number(me.json.expires_at);
      if (exp && Date.now() > exp) {
        log(`額度已過期。重新註冊通常只會換發 bearer，不會恢復已過期或用完的額度。見 ${OFFICIAL_DOCS.issue6}`);
      }
    } else {
      const d = describeHttpError(me);
      log(`讀取 /keys/me 失敗：${d.text}`);
      const why = explainKnownError(d.code, d.status);
      if (why) log(why);
    }
    if (state.lastRequestId) {
      const rec = await http('GET', `${ctx.net.apiUrl}/keys/me/receipts/${encodeURIComponent(state.lastRequestId)}`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        timeoutMs: 20_000,
      });
      if (rec.ok && rec.json) {
        log(`最近一次推論 request_id：${state.lastRequestId}`);
        log(`收據狀態：${rec.json.state || rec.json.status || rec.json.settlementStatus || '未知'}`);
        const r = rec.json;
        const txHash = r.tx_hash || r.txHash || r.settlement_tx || r.settlementTx || r.receipt?.tx_hash;
        const blockHash = r.block_hash || r.blockHash;
        const blockNumber = r.block_number || r.blockNumber;
        if (txHash || blockHash) {
          if (txHash) await printTxUrls(ctx.net, txHash);
          else printChainItem(ctx.net, { title: '收據區塊：', blockHash, blockNumber });
        } else {
          log('這張收據尚未提供可驗證的結算交易哈希。');
        }
        writePublicFile(join(ctx.dir, 'public-receipt.json'), redact(r));
      } else {
        log(`查詢最近收據失敗：${describeHttpError(rec).text}`);
      }
    }
  } else if (!quietHealth) {
    log('此目錄還沒有閘道憑證，尚未完成 enroll。測試網可改用 session run 做錢包直連付費推理。');
  }

  if (state.lastSessionChannelId || state.lastSessionSettleTx || state.lastSessionStatus) {
    log(`最近一次錢包直連 session：狀態 ${state.lastSessionStatus || '未知'}`);
    if (state.lastSessionChannelId) log(`  channel：${state.lastSessionChannelId}`);
    if (state.lastSessionMiner) log(`  礦工：${state.lastSessionMiner}`);
    if (state.lastSessionSettleTx) await printTxUrls(ctx.net, state.lastSessionSettleTx);
  }

  const vouchers = await fetchVouchers(ctx.net, info.address);
  if (vouchers.ok) {
    const sum = summarizeVouchers(vouchers.json);
    log(`voucher API：${sum.count} 張（${ctx.net.explorerUrl}/api/accounts/${info.address}/vouchers）`);
  } else if (vouchers.status && vouchers.status !== 404) {
    log(`查詢 voucher 失敗：${describeHttpError(vouchers).text}`);
  }
  return { info, health, balanceFlop };
}

// Testnet: the official faucet takes a signed agent claim (10 FLOP per wallet per rolling
// 24 h). The CLI (>= 0.10.0) signs and sends it. A claim is repeated with the SAME nonce only
// to reconcile it (the faucet never pays twice for one nonce); a new nonce is used only after
// the previous claim reached a final result. 429 daily_cap responses are not a payment, so we
// wait the server's retry_after and try again a bounded number of times (FAUCET_MAX_ATTEMPTS).
async function submitTestnetFaucetClaim(ctx, password, nonce, { signal, timeoutMs } = {}) {
  const timeout = timeoutMs == null ? 180_000 : Math.max(1, Number(timeoutMs) || 1);
  const res = await runFlopAsync([
    '--offline', '--network', 'testnet', '--keystore', ctx.keystore, '--password-env', 'FLOP_KEY_PASSWORD',
    '--json', 'faucet', 'request', '--nonce', String(nonce),
  ], { env: { FLOP_KEY_PASSWORD: password }, timeout, signal });
  const timedOut = Boolean(res.timedOut)
    || Boolean(res.error && /TIMEOUT/i.test(String(res.error.code || res.error.message || res.error)))
    || res.signal === 'SIGTERM'
    || res.signal === 'SIGKILL';
  const json = parseFlopCliJson(res.stdout, res.stderr);
  return {
    status: (json && json.status) || res.status || 0,
    json,
    parseError: !json,
    timeout: timedOut,
    error: timedOut
      ? 'CLI 等候逾時，尚未解析到確定結果'
      : (res.error ? String(res.error.message || res.error) : (!json ? `無法解析水龍頭回覆（CLI 結束碼 ${res.status}）` : null)),
  };
}

function writeFundStatusFile(path, payload) {
  if (!path) return;
  const resolved = resolve(path);
  const dir = dirname(resolved);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
  writePublicFile(resolved, redact(payload));
}

async function cmdFundTestnetLoop(ctx, info, loop, { balanceBefore } = {}) {
  const password = readPassword(ctx);
  const startedAt = nowTaipei();
  const startedMs = Date.now();
  log(`開始強制領水迴圈：每 ${loop.everySeconds} 秒用同一筆簽名申請重試，最長 ${loop.maxHours} 小時。同一時間只會有一筆申請。佇列已滿或申請沒送到水龍頭（faucet_busy）時，等候後改簽較高的新 nonce；結果不明或已進入佇列時，只用同一個 nonce 對帳，不會另簽。遇到到帳、額度／冷卻／資格拒絕、HTTP 429 或封鎖／濫用回覆會立刻停止；若有 Retry-After 會至少等那麼久。`);
  if (loop.statusFile) log(`公開狀態檔：${resolve(loop.statusFile)}`);

  const status = {
    startedAt,
    updatedAt: startedAt,
    address: info.address,
    network: 'testnet',
    everySeconds: loop.everySeconds,
    maxHours: loop.maxHours,
    phase: 'submitting',
    attempts: 0,
    nonce: null,
    lastKind: null,
    lastHttp: null,
    lastCode: null,
    lastMessage: null,
    stopReason: null,
    txHash: null,
    txUrl: null,
    amount: null,
    balanceBefore,
    balanceAfter: null,
    elapsedSeconds: 0,
  };
  writeFundStatusFile(loop.statusFile, status);

  const result = await runFaucetClaimLoop({
    everyMs: loop.everyMs,
    maxMs: loop.maxMs,
    signal: getAbortSignal(),
    sleepFn: (ms, signal) => sleepWithAbort(ms, signal || getAbortSignal()),
    newNonce: () => String(Date.now()),
    loadNonce: () => {
      const st = loadState(ctx.stateFile);
      return st.pendingFaucetNonce || null;
    },
    saveNonce: (nonce) => {
      saveState(ctx.stateFile, {
        address: info.address,
        network: 'testnet',
        pendingFaucetNonce: nonce,
      });
    },
    submitClaim: (nonce, opts = {}) => submitTestnetFaucetClaim(ctx, password, nonce, opts),
    watchdogMs: 30_000,
    killGraceMs: DEFAULT_SIGKILL_GRACE_MS,
    onAttemptStart: ({ attempt, nonce, remainingMs }) => {
      log(`第 ${attempt} 次送出領取（nonce ${nonce}），時限剩餘 ${Math.max(0, Math.ceil(remainingMs / 1000))} 秒…`);
    },
    onWatchdog: ({ attempt, nonce, waitedMs, remainingMs }) => {
      log(`第 ${attempt} 次仍在等候 CLI（nonce ${nonce}），已過 ${Math.round(waitedMs / 1000)} 秒，時限剩餘 ${Math.max(0, Math.ceil(remainingMs / 1000))} 秒…`);
    },
    onAttempt: async ({ attempt, nonce, submittedNonce, rotated, phase, classification: cls, elapsedMs }) => {
      const shortMsg = String(cls.msg || cls.code || cls.reason || '').slice(0, 280);
      log(`第 ${attempt} 次（nonce ${submittedNonce}）${rotated ? (cls.kind === 'did_not_reach' ? `；申請可能沒進佇列且 nonce 可能已用掉，等候後改簽較高的 ${nonce}` : `；水龍頭表示此 nonce 無效，改簽 ${nonce}`) : ''}：kind=${cls.kind} http=${cls.http || '-'} code=${cls.code || '-'} tx=${cls.txHash || '-'} ${shortMsg}`);
      if (cls.retryAfterMs) log(`回覆要求至少再等 ${Math.ceil(cls.retryAfterMs / 1000)} 秒（Retry-After），不會提早重試。`);
      Object.assign(status, {
        updatedAt: nowTaipei(),
        attempts: attempt,
        nonce,
        phase,
        lastKind: cls.kind,
        lastHttp: cls.http || null,
        lastCode: cls.code || cls.reason || null,
        lastMessage: shortMsg || null,
        txHash: cls.txHash || status.txHash,
        txUrl: cls.txHash ? explorerTxUrl(ctx.net, cls.txHash) : status.txUrl,
        amount: cls.amount ?? status.amount,
        elapsedSeconds: Math.round(elapsedMs / 1000),
      });
      writeFundStatusFile(loop.statusFile, status);
    },
  });

  status.updatedAt = nowTaipei();
  status.attempts = result.attempts;
  status.nonce = result.nonce;
  status.phase = result.phase;
  status.stopReason = (result.stopReason === 'max_hours') ? 'max_time' : result.stopReason;
  if (status.stopReason === 'max_time') status.status = 'max_time';
  status.txHash = result.txHash;
  status.txUrl = result.txHash ? explorerTxUrl(ctx.net, result.txHash) : null;
  status.amount = result.amount;
  status.elapsedSeconds = Math.round(result.elapsedMs / 1000);
  status.paid = result.paid;

  if (result.paid) {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      lastFaucetTx: result.txHash,
      pendingFaucetNonce: null,
      lastFaucetNonce: result.nonce,
    });
    if (result.last) writePublicFile(join(ctx.dir, 'public-faucet.json'), redact(result.last));
    log(`水龍頭回覆已到帳：amount=${result.amount ?? 'n/a'}，tx=${result.txHash || 'n/a'}，共嘗試 ${result.attempts} 次。`);
    await confirmFaucet(ctx, info, result.txHash);
  } else if (result.stopReason === 'rate_limited') {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      pendingFaucetNonce: result.nonce,
      lastFailedFaucetNonce: result.nonce,
    });
    log(`已停止：遇到 HTTP 429 或限流／封鎖／濫用回覆（kind=${result.last?.kind} code=${result.last?.code || '-'}）。同一個 nonce ${result.nonce} 已保留，不會改簽或繞過限制。共嘗試 ${result.attempts} 次。`);
  } else if (result.stopReason === 'refused') {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      pendingFaucetNonce: null,
      lastFailedFaucetNonce: result.nonce,
      lastReconciledFaucetNonce: result.nonce,
    });
    log(`已停止：水龍頭明確拒絕（額度／冷卻／資格，kind=${result.last?.kind} code=${result.last?.code || '-'}）。共嘗試 ${result.attempts} 次。`);
  } else if (result.stopReason === 'max_time' || result.stopReason === 'max_hours') {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      pendingFaucetNonce: result.nonce,
    });
    log(`已達 ${loop.maxHours} 小時時限，停止重試並保留 nonce ${result.nonce}，之後可用同一個 nonce 對帳。共嘗試 ${result.attempts} 次。`);
  } else if (result.stopReason === 'aborted') {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      pendingFaucetNonce: result.nonce,
    });
    log(`已中止。nonce ${result.nonce} 已保留，之後會用同一筆對帳。共嘗試 ${result.attempts} 次。`);
  } else {
    saveState(ctx.stateFile, {
      address: info.address,
      network: 'testnet',
      pendingFaucetNonce: result.nonce,
    });
    log(`領水迴圈結束：reason=${result.stopReason}，nonce ${result.nonce}，共嘗試 ${result.attempts} 次。`);
  }

  const accAfter = await explorerAccount(ctx.net, info.address);
  if (accAfter.ok && accAfter.json) {
    const raw = flopFromRaw(accAfter.json.balance ?? accAfter.json.free);
    status.balanceAfter = Number(raw);
    log(`結束時餘額：${raw} FLOP`);
  }
  writeFundStatusFile(loop.statusFile, status);
  return {
    skipped: false,
    loop: true,
    paid: result.paid,
    stopReason: result.stopReason,
    attempts: result.attempts,
    txHash: result.txHash,
    address: info.address,
    nonce: result.nonce,
    balance: status.balanceAfter,
  };
}

async function cmdFundTestnet(ctx, flags = {}) {
  const info = requireWallet(ctx);
  const loop = parseFundLoopOptions(flags);
  log(`準備為 ${info.address} 向測試網水龍頭領 10 FLOP（簽名領取，每個錢包每 24 小時一次）。`);
  log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  try {
    const limitsUrl = `${ctx.net.faucetUrl.replace(/\/$/, '')}/limits`;
    const limits = await http('GET', limitsUrl, { timeoutMs: 20_000 });
    if (limits.ok && limits.json) {
      const hint = describeFaucetLimits(limits.json);
      if (hint.message) log(`水龍頭規則：${hint.message}`);
    }
  } catch {}

  const acc = await explorerAccount(ctx.net, info.address);
  let balanceBefore = null;
  if (acc.ok && acc.json) {
    const raw = flopFromRaw(acc.json.balance ?? acc.json.free);
    balanceBefore = Number(raw);
    log(`領取前餘額：${raw} FLOP`);
    if (!loop.force && Number(raw) >= 1) {
      log('餘額已達 1 FLOP，不再向水龍頭申請，以免占用 24 小時額度。若要強制領取，請加 --force。');
      const st = loadState(ctx.stateFile);
      return { skipped: true, balance: Number(raw), address: info.address, txHash: st.lastFaucetTx || null };
    }
    if (loop.force && Number(raw) >= 1) {
      log('已加 --force，忽略「餘額已滿 1 FLOP 則跳過」規則，繼續申請。');
    }
  }

  if (loop.looping) {
    return cmdFundTestnetLoop(ctx, info, loop, { balanceBefore });
  }

  const password = readPassword(ctx);
  const maxAttempts = Math.max(1, Number(process.env.FAUCET_MAX_ATTEMPTS || 6));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const state = loadState(ctx.stateFile);
    const nonce = state.pendingFaucetNonce || String(Date.now());
    saveState(ctx.stateFile, { address: info.address, pendingFaucetNonce: nonce });
    log(`第 ${attempt}/${maxAttempts} 次送出領取（nonce ${nonce}）…`);
    const res = runFlop([
      '--offline', '--network', 'testnet', '--keystore', ctx.keystore, '--password-env', 'FLOP_KEY_PASSWORD',
      '--json', 'faucet', 'request', '--nonce', nonce,
    ], { env: { FLOP_KEY_PASSWORD: password } });
    // The CLI prints its JSON result on stdout for success and on stderr for failures.
    let j = null;
    for (const chunk of [res.stdout || '', res.stderr || '']) {
      const i = chunk.indexOf('{');
      const k = chunk.lastIndexOf('}');
      if (i < 0 || k <= i) continue;
      try { j = JSON.parse(chunk.slice(i, k + 1)); break; } catch {}
    }
    if (!j) {
      throw new RetryStopError(`無法解析水龍頭回覆（CLI 結束碼 ${res.status}）。為避免重複領取，請稍後用同一個 nonce ${nonce} 對帳。`, { exitCode: 6 });
    }
    const txHash = j.txHash || j.tx_hash || j.transaction?.hash || null;
    if (j.ok !== false && (txHash || j.ok === true)) {
      log(`水龍頭回覆：status=${j.status ?? j.state ?? 'ok'}${j.amount != null ? `，amount=${j.amount}` : ''}`);
      saveState(ctx.stateFile, { address: info.address, lastFaucetTx: txHash, pendingFaucetNonce: null, lastFaucetNonce: nonce });
      writePublicFile(join(ctx.dir, 'public-faucet.json'), redact(j));
      await confirmFaucet(ctx, info, txHash);
      return { skipped: false, txHash, address: info.address };
    }
    const reason = j.reason || j.code || 'unknown';
    if (reason === 'daily_cap' || j.status === 429) {
      // Rate limited: no payment was made. The claim is final, so use a fresh nonce next time.
      saveState(ctx.stateFile, { pendingFaucetNonce: null });
      const waitS = Math.max(5, Number(j.retry_after_seconds || 70)) + 5;
      log(`水龍頭全站每日額度暫時滿了（${reason}），沒有扣款。${attempt < maxAttempts ? `等 ${waitS} 秒再試（不會密集重試）。` : '已達重試上限。'}`);
      if (attempt < maxAttempts) { await sleepWithAbort(waitS * 1000, getAbortSignal()); continue; }
      throw new RetryStopError('水龍頭額度仍滿，已停止。請稍後再用同一個錢包執行 fund，不要改開新錢包。', { exitCode: 6, extra: redact(j) });
    }
    // Any other outcome: keep the nonce so a retry reconciles instead of paying twice.
    throw new RetryStopError(`水龍頭回覆：${j.message || reason}。已保留 nonce ${nonce}，下次執行會用同一個 nonce 對帳，不會重複領。`, { exitCode: 6, extra: redact(j) });
  }
}

async function cmdFund(ctx, flags = {}) {
  if (ctx.net.network === 'testnet') return cmdFundTestnet(ctx, flags);
  const info = requireWallet(ctx);
  log(`準備為 ${info.address} 申請測試 FLOP。`);
  log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);

  const fundUrl = `${ctx.net.faucetUrl.replace(/\/$/, '')}/fund`;
  const limitsUrl = `${ctx.net.faucetUrl.replace(/\/$/, '')}/limits`;

  const result = await withRetry('水龍頭領水', async () => {
    const acc = await explorerAccount(ctx.net, info.address);
    const accCls = classifyHttp(acc, { context: 'explorer' });
    if (!acc.ok && shouldRetryKind(accCls.kind)) {
      throw new RetryableError(`無法讀取瀏覽器帳戶：${describeHttpError(acc).text}`, { retryAfterMs: accCls.retryAfterMs, extra: accCls });
    }
    if (acc.ok && acc.json) {
      const raw = flopFromRaw(acc.json.balance ?? acc.json.free);
      const flop = Number(raw);
      log(`目前瀏覽器餘額：${raw} FLOP`);
      if (flop >= 1) {
        log('餘額已達註冊門檻（至少 1 FLOP），不再向水龍頭重送，以免觸發同一地址 24 小時冷卻。');
        const state = loadState(ctx.stateFile);
        if (state.lastFaucetTx) await printTxUrls(ctx.net, state.lastFaucetTx);
        return { skipped: true, balance: flop, address: info.address, txHash: state.lastFaucetTx || null };
      }
    }

    const state = loadState(ctx.stateFile);
    if (state.lastFaucetTx) {
      const found = await lookupTx(ctx.net, state.lastFaucetTx);
      if (found?.tx) {
        log('發現先前水龍頭交易已上鏈，改為等候到帳，不會再送申請。');
        return { skipped: false, txHash: state.lastFaucetTx, address: info.address, alreadyPosted: true };
      }
    }

    const limits = await http('GET', limitsUrl, { timeoutMs: 20_000 });
    if (limits.ok && limits.json) {
      const st = limits.json.faucet?.status || limits.json.status;
      log(`水龍頭 limits：status=${st ?? '未知'}`);
      const hint = describeFaucetLimits(limits.json);
      if (hint.message) log(`水龍頭規則：${hint.message}`);
      if (st && st !== 'open') {
        throw new RetryableError(`水龍頭目前不是 open（${st}），等候後再試。`, { retryAfterMs: extractRetryAfterMs(limits) });
      }
    } else if (!limits.ok) {
      log(`讀取水龍頭 limits 暫時失敗：${describeHttpError(limits).text}，仍會嘗試申請。`);
    }

    log(`正在 POST ${fundUrl} …`);
    const fund = await http('POST', fundUrl, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: { address: info.address },
      timeoutMs: 60_000,
    });
    const cls = classifyHttp(fund, { context: 'faucet' });
    const d = describeHttpError(fund);

    if (cls.kind === 'skip') {
      log(`水龍頭回覆此地址已領過（${cls.reason}）。改以餘額確認，不會再送申請。`);
      return { skipped: true, pendingConfirm: true, address: info.address, txHash: fund.json?.txHash || fund.json?.tx_hash || state.lastFaucetTx || null };
    }
    if (cls.kind === 'wait-reset') {
      const when = cls.retryAfterMs != null ? nowTaipei(new Date(Date.now() + cls.retryAfterMs)) : '未知';
      throw new RetryableError(
        `水龍頭已達每日上限或仍在冷卻。等到重置時間（約 ${when}）再以同一個錢包申請，不會密集重試。`,
        { retryAfterMs: cls.retryAfterMs, extra: d.body, code: cls.code },
      );
    }
    if (cls.kind === 'stop') {
      throw new RetryStopError(
        `水龍頭已達每日上限或仍在冷卻，且回覆沒有重置時間。請稍後再用同一個錢包執行 fund，不要改開新錢包、也不要密集重試。\n${d.text}`,
        { exitCode: 6, extra: d.body, code: cls.code },
      );
    }
    if (!fund.ok || fund.json?.success === false) {
      if (shouldRetryKind(cls.kind) || cls.kind === 'retry') {
        throw new RetryableError(`水龍頭暫時失敗：${d.text}`, { retryAfterMs: cls.retryAfterMs, extra: d.body, code: cls.code });
      }
      const why = explainKnownError(d.code, d.status);
      throw new RetryStopError(`水龍頭拒絕：${d.text}${why ? `\n${why}` : ''}\n請不要改開新錢包來回試。`, { exitCode: 6, extra: d.body, code: d.code });
    }

    const txHash = fund.json?.txHash || fund.json?.tx_hash || null;
    log(`水龍頭回覆成功：${fund.json?.amount ?? 25} FLOP，tier=${fund.json?.tier ?? 'anonymous'}，status=${fund.json?.status ?? 'n/a'}`);
    if (!txHash) log('回覆沒有 txHash，改以帳戶餘額確認。');
    else saveState(ctx.stateFile, { address: info.address, lastFaucetTx: txHash });
    return { skipped: false, txHash, address: info.address, alreadyPosted: true };
  }, retryOpts('always'));

  if (result.skipped && result.balance != null && !result.pendingConfirm) return result;
  await confirmFaucet(ctx, info, result.txHash || null);
  return result;
}

async function confirmFaucet(ctx, info, txHash) {
  if (txHash) {
    await withRetry('確認水龍頭交易上鏈', async () => {
      const found = await lookupTx(ctx.net, txHash);
      if (found?.tx) {
        printChainItem(ctx.net, {
          title: '水龍頭交易已上鏈。',
          txHash,
          blockHash: found.block?.hash || found.tx.blockHash,
          blockNumber: found.block?.number ?? found.tx.blockNumber,
          timestamp: found.block?.timestamp ?? found.tx.timestamp,
        });
        saveState(ctx.stateFile, {
          address: info.address,
          lastFaucetTx: txHash,
          lastFaucetBlock: found.block?.hash || found.tx.blockHash,
          lastFaucetBlockNumber: found.block?.number ?? found.tx.blockNumber,
          lastFaucetTimestamp: found.block?.timestamp ?? found.tx.timestamp,
        });
        return found;
      }
      throw new RetryableError(`已有交易哈希，但瀏覽器暫時查不到明細：${explorerTxUrl(ctx.net, txHash)}`);
    }, retryOpts('on-retry'));
  }

  await withRetry('確認測試幣到帳', async () => {
    const again = await explorerAccount(ctx.net, info.address);
    const cls = classifyHttp(again, { context: 'explorer' });
    if (again.ok && again.json && Number(flopFromRaw(again.json.balance ?? again.json.free)) > 0) {
      const balance = flopFromRaw(again.json.balance ?? again.json.free);
      log(`到帳確認：瀏覽器餘額 ${balance} FLOP`);
      return balance;
    }
    if (!again.ok && shouldRetryKind(cls.kind)) {
      throw new RetryableError(`無法讀取瀏覽器帳戶：${describeHttpError(again).text}`, { retryAfterMs: cls.retryAfterMs });
    }
    throw new RetryableError('瀏覽器尚未看到餘額變化，繼續等候到帳，不會再向水龍頭申請。');
  }, retryOpts('on-retry'));
}

async function cmdEnroll(ctx) {
  const info = requireWallet(ctx);
  log(`準備為 ${info.address} 註冊閘道。註冊是 HTTP 發憑證，通常不會產生鏈上交易。`);

  const existing = readGatewayKey(ctx);
  if (existing) {
    const me = await http('GET', `${ctx.net.apiUrl}/keys/me`, {
      headers: { Authorization: `Bearer ${existing}`, Accept: 'application/json' },
      timeoutMs: 20_000,
    });
    if (me.ok && me.json) {
      log('此目錄已有可用的閘道憑證，視為已註冊，不會重送註冊。');
      if (me.json.model) log(`模型：${me.json.model}`);
      if (me.json.remaining_quota != null) log(`remaining_quota：${me.json.remaining_quota} FLOP（這是閘道額度，不是錢包餘額）`);
      if (me.json.expires_at) log(`額度到期：${msToTaipei(me.json.expires_at) || me.json.expires_at}`);
      return { skipped: true, alreadyEnrolled: true, model: me.json.model, remaining_quota: me.json.remaining_quota, expires_at: me.json.expires_at };
    }
    log('既有閘道憑證目前無法使用，將重新註冊。');
  }

  const acc0 = await explorerAccount(ctx.net, info.address);
  if (acc0.ok && acc0.json) {
    log(`註冊前瀏覽器餘額：${flopFromRaw(acc0.json.balance ?? acc0.json.free)} FLOP（這是鏈上數字，閘道仍可能回報 wallet_unfunded）。`);
  }

  await waitForHealth(ctx.net, '註冊閘道');

  return withRetry('閘道註冊', async () => {
    const { pair } = await loadSigner(ctx);
    const { u8aToHex, stringToU8a } = require('@polkadot/util');
    const challenge = await http('GET', `${ctx.net.apiUrl}/enroll/wallet/challenge?address=${encodeURIComponent(info.address)}`, { timeoutMs: 30_000 });
    writeSecretFile(join(ctx.dir, '.enroll-challenge.json'), { status: challenge.status, body: challenge.json || challenge.text });
    const chCls = classifyHttp(challenge, { context: 'challenge' });
    if (ctx.net.network === 'testnet' && challenge.status === 404) {
      throw new RetryStopError(
        '測試網閘道目前沒有開放錢包註冊（enroll/wallet/challenge 回 404），所以無法取得閘道 API key；' +
          '未帶 key 的推論請求只會得到 402 payment_required（"Direct public payment-proof settlement is not enabled. Use a funded FLOP API key."）。' +
          '這不是腳本問題，等官方開放後再執行 enroll。請不要改用 `flop agent credential`，它會另外建立並領水第二個錢包。',
        { exitCode: 3, code: 'testnet_enroll_closed' },
      );
    }
    if (!challenge.ok || !challenge.json?.message) {
      const d = describeHttpError(challenge);
      if (shouldRetryKind(chCls.kind) || chCls.kind === 'retry') {
        throw new RetryableError(`取得 challenge 失敗：${d.text}`, { retryAfterMs: chCls.retryAfterMs, extra: d.body, code: chCls.code });
      }
      throw new RetryStopError(`取得 challenge 失敗：${d.text}`, { exitCode: 3, extra: d.body, code: d.code });
    }
    const message = challenge.json.message;
    const signature = u8aToHex(pair.sign(stringToU8a(message)));
    const enroll = await http('POST', `${ctx.net.apiUrl}/enroll/wallet`, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: { address: info.address, message, signature },
      timeoutMs: 45_000,
    });
    writeSecretFile(join(ctx.dir, '.enroll-response.json'), { status: enroll.status, headers: enroll.headers, body: enroll.json || enroll.text });
    const cls = classifyHttp(enroll, { context: 'enroll' });
    const d = describeHttpError(enroll);

    if (cls.kind === 'skip') {
      if (enroll.json?.key) {
        log('閘道回覆此錢包已註冊，並提供憑證，將寫入本機（不會顯示內容）。');
        return saveEnrollment(ctx, info, enroll);
      }
      if (readGatewayKey(ctx)) {
        log('閘道回覆此錢包已註冊，沿用本機既有憑證。');
        return { skipped: true, alreadyEnrolled: true };
      }
      throw new RetryStopError(`閘道表示已註冊，但回覆沒有憑證，本機也沒有可用的 gateway-key。${d.text}`, { exitCode: 4, extra: d.body, code: cls.code });
    }

    if ([200, 201].includes(enroll.status) && enroll.json?.key) {
      return saveEnrollment(ctx, info, enroll);
    }

    if (shouldRetryKind(cls.kind) || cls.kind === 'retry') {
      const why = explainKnownError(d.code, d.status);
      throw new RetryableError(`閘道註冊暫時失敗：${d.text}${why ? `；${why}` : ''}`, { retryAfterMs: cls.retryAfterMs, extra: d.body, code: cls.code });
    }

    const why = explainKnownError(d.code, d.status);
    const accAfter = await explorerAccount(ctx.net, info.address);
    const extra = [];
    if (accAfter.ok && accAfter.json) extra.push(`鏈上瀏覽器仍顯示 ${flopFromRaw(accAfter.json.balance ?? accAfter.json.free)} FLOP，nonce ${accAfter.json.nonce}。`);
    extra.push('此次註冊沒有鏈上交易。');
    throw new RetryStopError(`閘道註冊失敗：${d.text}${why ? `\n${why}` : ''}\n${extra.join('\n')}`, { exitCode: 4, extra: d.body, code: d.code });
  }, retryOpts('always'));
}

function saveEnrollment(ctx, info, enroll) {
  writeSecretFile(ctx.gatewayKey, `${enroll.json.key}\n`);
  const pub = {
    ok: true,
    http: enroll.status,
    enrolledAt: nowTaipei(),
    dateHeader: enroll.headers.date || null,
    model: enroll.json.model,
    remaining_quota: enroll.json.remaining_quota,
    expires_at: enroll.json.expires_at,
    expires_at_taipei: msToTaipei(enroll.json.expires_at),
    key_path: ctx.gatewayKey,
    on_chain: false,
  };
  writePublicFile(join(ctx.dir, 'public-enrollment.json'), pub);
  saveState(ctx.stateFile, {
    address: info.address,
    enrolledAt: pub.enrolledAt,
    model: pub.model,
    expires_at: pub.expires_at,
    enrollmentOnChain: false,
  });
  log(`註冊成功（HTTP ${enroll.status}）。模型：${pub.model}`);
  log(`remaining_quota：${pub.remaining_quota} FLOP（這是閘道額度，不是錢包餘額）`);
  log(`額度到期：${pub.expires_at_taipei || pub.expires_at}`);
  log(`憑證已寫入 ${ctx.gatewayKey}（權限 600），不會顯示內容。`);
  log('閘道註冊本身不上鏈，因此沒有註冊交易或區塊 URL。');
  return pub;
}

function pickTxHash(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return receipt.tx_hash || receipt.txHash || receipt.settlement_tx || receipt.settlementTx ||
    receipt.settlementTxHash || receipt.x_flop_receipt?.tx_hash || receipt.receipt?.tx_hash ||
    receipt.evidence?.tx_hash || null;
}

function inferConfirmMs() {
  const n = Number(process.env.INFER_CONFIRM_MS || 600_000);
  return Number.isFinite(n) && n >= 10_000 ? n : 600_000;
}

function receiptPollMs() {
  const n = Number(process.env.RECEIPT_POLL_MS || 15_000);
  return Number.isFinite(n) && n >= 1000 ? n : 15_000;
}

function isPendingInference(state) {
  if (!state?.lastRequestId) return false;
  const st = String(state.lastInferenceStatus || '').toLowerCase();
  const rec = String(state.lastReceiptState || '').toLowerCase();
  if (rec === 'settled' || st === 'settled') return false;
  if (['rejected', 'not_accepted', 'terminal-failed', 'released'].includes(st)) return false;
  if (!st) return rec !== 'settled';
  return true;
}

async function fetchKeysMe(ctx, key) {
  return httpRetry('讀取閘道額度', 'keys', 'GET', `${ctx.net.apiUrl}/keys/me`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeoutMs: 20_000,
  });
}

function assertQuotaUsable(me) {
  if (!me.ok || !me.json) {
    const d = describeHttpError(me);
    const why = explainKnownError(d.code, d.status);
    throw new RetryStopError(`無法讀取閘道額度：${d.text}${why ? `\n${why}` : ''}`, { exitCode: 5, extra: d.body, code: d.code });
  }
  if (me.json.expires_at && Date.now() > Number(me.json.expires_at)) {
    throw new RetryStopError(`閘道額度已於 ${msToTaipei(me.json.expires_at)} 過期。重新註冊通常不能恢復過期額度。見 ${OFFICIAL_DOCS.issue6}`, { exitCode: 5, extra: redact(me.json) });
  }
  if (me.json.remaining_quota != null && Number(me.json.remaining_quota) <= 0) {
    throw new RetryStopError('閘道額度已用完（remaining_quota ≤ 0）。不會重送付費請求來「再試一次」。', { exitCode: 5, extra: redact(me.json) });
  }
}

async function lookupReceipt(ctx, key, idem) {
  const rec = await http('GET', `${ctx.net.apiUrl}/keys/me/receipts/${encodeURIComponent(idem)}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeoutMs: 20_000,
  });
  if (rec.ok && rec.json) return rec.json;
  if (rec.status === 404) {
    const list = await http('GET', `${ctx.net.apiUrl}/keys/me/receipts`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      timeoutMs: 20_000,
    });
    const listCls = classifyHttp(list, { context: 'receipt' });
    if (!list.ok && list.status !== 404 && shouldRetryKind(listCls.kind)) {
      throw new RetryableError(`查收據列表暫時失敗：${describeHttpError(list).text}`, { retryAfterMs: listCls.retryAfterMs, extra: describeHttpError(list).body });
    }
    const rows = Array.isArray(list.json) ? list.json : (list.json?.receipts || list.json?.data || []);
    return rows.find((r) => r.request_id === idem || r.requestId === idem || r.id === idem) || null;
  }
  const cls = classifyHttp(rec, { context: 'receipt' });
  const d = describeHttpError(rec);
  if (shouldRetryKind(cls.kind) || cls.kind === 'retry') {
    throw new RetryableError(`查收據暫時失敗：${d.text}`, { retryAfterMs: cls.retryAfterMs, extra: d.body });
  }
  throw new RetryStopError(`查收據失敗：${d.text}`, { exitCode: 5, extra: d.body, code: d.code });
}

async function waitForInferenceOutcome(ctx, { key, idem, nonceBefore, info }) {
  const started = Date.now();
  const confirmMs = inferConfirmMs();
  const pollMs = receiptPollMs();
  log(`開始查詢收據 request_id=${idem}。已送出的請求不會在結果確認前重送。若收據尚在處理，會一直等到結算；若等候 ${Math.round(confirmMs / 1000)} 秒後仍無收據且 nonce 未變，才視為未被接受。`);

  while (true) {
    if (getAbortSignal().aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      err.aborted = true;
      throw err;
    }
    const receipt = await withRetry('查詢推論收據', () => lookupReceipt(ctx, key, idem), retryOpts('on-retry'));
    if (receipt) {
      const lastState = receipt.state || receipt.status || receipt.settlementStatus;
      writePublicFile(join(ctx.dir, 'public-receipt.json'), redact(receipt));
      const recCls = classifyReceiptState(receipt);
      const extra = [];
      if (receipt.response_status != null) extra.push(`response_status=${receipt.response_status}`);
      if (receipt.reserved_spend != null) extra.push(`reserved_spend=${receipt.reserved_spend}`);
      if (receipt.settled_spend != null) extra.push(`settled_spend=${receipt.settled_spend}`);
      if (receipt.channel_id) extra.push('有 channel');
      log(`收據狀態：${lastState || '未知'}${extra.length ? `（${extra.join('，')}）` : ''}`);
      if (recCls.kind === 'settled') {
        const txHash = pickTxHash(receipt);
        saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'settled', lastReceiptState: lastState, lastSettlementTx: txHash || loadState(ctx.stateFile).lastSettlementTx || null });
        return { kind: 'settled', receipt, lastState, txHash };
      }
      if (recCls.kind === 'terminal-failed') {
        saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'terminal-failed', lastReceiptState: lastState });
        return { kind: 'terminal-failed', receipt, lastState, txHash: pickTxHash(receipt) };
      }
      if (recCls.kind === 'released') {
        log('收據為 released：請求失敗、保留額度已釋放，沒有 channel 時通常不會上鏈扣款。不會繼續空等結算，也不會用同一把 Idempotency-Key 重送。');
        saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'released', lastReceiptState: lastState });
        return { kind: 'released', receipt, lastState, txHash: pickTxHash(receipt) };
      }
      log('收據尚在處理（reserved／estimated 等），繼續等候結算，不會重送推論。');
    } else {
      log('收據尚不存在，先核對鏈上 nonce，不會重送推論。');
      const acc = await explorerAccount(ctx.net, info.address);
      const cls = classifyHttp(acc, { context: 'explorer' });
      if (acc.ok && acc.json) {
        const nonce = acc.json.nonce;
        log(`目前 nonce=${nonce}${nonceBefore != null ? `（送出前為 ${nonceBefore}）` : ''}，餘額 ${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP`);
        const nonceUnchanged = nonceBefore == null || nonce == null || Number(nonce) === Number(nonceBefore);
        const txHash = loadState(ctx.stateFile).lastSettlementTx || null;
        if (!nonceUnchanged) {
          log('鏈上 nonce 已改變，可能已有交易入帳。繼續等收據，不會重送。');
        } else if (Date.now() - started >= confirmMs && !txHash) {
          log(`已等候 ${Math.round((Date.now() - started) / 1000)} 秒，仍無收據、nonce 未變、也沒有結算交易，視為請求未被接受。`);
          saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'not_accepted', lastReceiptState: null });
          return { kind: 'not_accepted', receipt: null, lastState: null, txHash: null, nonce };
        }
      } else if (shouldRetryKind(cls.kind)) {
        log(`讀取帳戶暫時失敗：${describeHttpError(acc).text}，稍後再查，不會重送。`);
      }
    }
    await sleepWithAbort(pollMs, getAbortSignal());
  }
}

async function finishInfer(ctx, info, key, { idem, lastState, receipt, txHash, receiptHint }) {
  const me2 = await http('GET', `${ctx.net.apiUrl}/keys/me`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeoutMs: 20_000,
  });
  if (me2.ok && me2.json) log(`推論後 remaining_quota：${me2.json.remaining_quota}`);

  const hash = txHash || pickTxHash(receipt) || pickTxHash(receiptHint);
  if (hash) {
    await printTxUrls(ctx.net, hash);
    saveState(ctx.stateFile, { lastRequestId: idem, lastSettlementTx: hash, lastReceiptState: lastState, lastInferenceStatus: lastState && String(lastState).toLowerCase() === 'settled' ? 'settled' : loadState(ctx.stateFile).lastInferenceStatus });
  } else if (String(lastState || '').toLowerCase() === 'settled') {
    log('收據已是 settled，但回傳裡沒有交易哈希。請用 status 再查，或到帳戶頁核對是否出現新交易。');
    log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  }
  const acc = await explorerAccount(ctx.net, info.address);
  if (acc.ok && acc.json) log(`目前錢包餘額：${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP`);
  return { requestId: idem, state: lastState, txHash: hash, receipt };
}

async function cmdInfer(ctx, flags) {
  const info = requireWallet(ctx);
  const key = readGatewayKey(ctx);
  if (!key) fail('還沒有閘道憑證。請先成功執行 enroll。', 5);

  const timeoutMs = Number(flags['timeout-ms'] || process.env.FLOP_INFER_TIMEOUT_MS || 120_000);
  const prompt = (typeof flags.prompt === 'string' && flags.prompt) ? flags.prompt : 'Say hello in one short sentence.';

  let state = loadState(ctx.stateFile);
  let idem = null;

  if (isPendingInference(state)) {
    idem = state.lastRequestId;
    log(`發現尚未確認結果的推論 request_id=${idem}（狀態：${state.lastInferenceStatus || '未知'}），先查收據與鏈上紀錄，不會先重送。`);
    await waitForHealth(ctx.net, '查詢先前推論結果');
    const outcome = await waitForInferenceOutcome(ctx, { key, idem, nonceBefore: state.lastInferenceNonce, info });
    if (outcome.kind === 'settled') {
      log('先前那一次推論已結算，這次不再另發新的付費請求。');
      return finishInfer(ctx, info, key, { idem, ...outcome });
    }
    if (outcome.kind === 'terminal-failed') {
      throw new RetryStopError('收據顯示此次推論已結束且失敗，不會重送以免重複扣款。請用 status 查詳情。', { exitCode: 5, extra: redact(outcome.receipt) });
    }
    if (outcome.kind === 'released') {
      const delay = computeBackoffMs(1, retryCfg());
      log(`先前那一次推論的收據是 released（未結算、通常未扣款）。將改用新的 Idempotency-Key 再試，因為同一把 key 可能只會得到同一張已釋放的收據。先等候 ${(delay / 1000).toFixed(1)} 秒。`);
      await sleepWithAbort(delay, getAbortSignal());
      idem = null;
    } else {
      log('已確認前一次請求未被接受。將用同一個 Idempotency-Key 再送一次，避免重複扣款。');
    }
  } else if (state.lastRequestId && String(state.lastInferenceStatus || state.lastReceiptState || '').toLowerCase() === 'settled') {
    idem = randomUUID();
  } else {
    idem = randomUUID();
  }

  if (!idem) idem = randomUUID();
  let sendAttempts = 0;
  let lastRetryAfterMs = null;

  while (true) {
    await waitForHealth(ctx.net, '發推論');
    const me = await fetchKeysMe(ctx, key);
    assertQuotaUsable(me);

    state = loadState(ctx.stateFile);
    const model = flags.model || me.json.scope?.model || me.json.model || state.model;
    if (!model) throw new RetryStopError('不知道該用哪個模型。請重新 enroll，或用 --model 指定註冊回傳的模型。', { exitCode: 5 });

    sendAttempts += 1;
    const cfg = retryCfg();
    if (cfg.max > 0 && sendAttempts > cfg.max) {
      throw new RetryStopError(`推論已嘗試 ${sendAttempts - 1} 次仍未結算，已達 RETRY_MAX=${cfg.max}，停止以免持續打閘道。`, { exitCode: 5 });
    }
    log(`即將發恰好一次推論（第 ${sendAttempts} 次送出）。模型：${model}，max_tokens=64，Idempotency-Key 已寫入本機公開檔。同一個未確認的請求只會用同一把 key，不會另開新的付款。`);
    writePublicFile(join(ctx.dir, 'last-request-id.txt'), `${idem}\n`);

    const accBefore = await explorerAccount(ctx.net, info.address);
    const nonceBefore = accBefore.ok && accBefore.json ? accBefore.json.nonce : (state.lastInferenceNonce ?? null);
    if (accBefore.ok && accBefore.json) log(`送出前 nonce=${nonceBefore}，餘額 ${flopFromRaw(accBefore.json.balance ?? accBefore.json.free)} FLOP`);
    saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'sending', lastInferenceNonce: nonceBefore, lastInferenceAt: nowTaipei(), model });

    const chat = await http('POST', `${ctx.net.apiUrl}/chat/completions`, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'Idempotency-Key': idem,
      },
      body: {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 64,
      },
      timeoutMs,
    });
    writeSecretFile(join(ctx.dir, '.chat-response.json'), { status: chat.status, headers: chat.headers, body: chat.json || chat.text });
    writePublicFile(join(ctx.dir, 'public-chat.json'), { status: chat.status, request_id: idem, body: redact(chat.json) || (chat.text || '').slice(0, 2000) });

    const cls = classifyHttp(chat, { context: 'infer' });
    lastRetryAfterMs = extractRetryAfterMs(chat);
    let receiptHint = null;
    if (chat.ok) {
      saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'sent' });
      const reply = chat.json?.choices?.[0]?.message?.content ?? chat.json?.choices?.[0]?.text ?? null;
      if (reply) log(`模型回覆摘要：${String(reply).replace(/\s+/g, ' ').slice(0, 400)}`);
      else log('回應沒有可顯示的文字內容（完整內容已寫入 public-chat.json，已去掉祕密欄位）。');
      receiptHint = chat.json?.x_flop_receipt || chat.json?.x_flop || null;
      if (receiptHint) log(`回應附帶收據資訊：${JSON.stringify(redact(receiptHint)).slice(0, 500)}`);
    } else if (cls.kind === 'permanent' || cls.kind === 'stop') {
      saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'not_accepted' });
      const d = describeHttpError(chat);
      const why = explainKnownError(d.code, d.status);
      throw new RetryStopError(`推論請求被拒絕：${d.text}${why ? `\n${why}` : ''}\nrequest_id=${idem}。此為確定錯誤，不會重送。`, { exitCode: 5, extra: d.body, code: d.code });
    } else {
      saveState(ctx.stateFile, { lastRequestId: idem, lastInferenceStatus: 'unknown' });
      const d = describeHttpError(chat);
      log(`推論請求沒有成功回應（${d.text}）。先查收據與鏈上紀錄，不會立即重送。`);
    }

    const outcome = await waitForInferenceOutcome(ctx, { key, idem, nonceBefore, info });
    if (outcome.kind === 'settled') {
      return finishInfer(ctx, info, key, { idem, receiptHint, ...outcome });
    }
    if (outcome.kind === 'terminal-failed') {
      throw new RetryStopError('收據顯示此次推論已結束且失敗，不會重送以免重複扣款。請用 status 查詳情。', { exitCode: 5, extra: redact(outcome.receipt) });
    }
    if (outcome.kind === 'released') {
      const delay = computeBackoffMs(sendAttempts, retryCfg(), lastRetryAfterMs);
      const raNote = lastRetryAfterMs != null ? '（已遵守 Retry-After）' : '';
      lastRetryAfterMs = null;
      log(`將在 ${(delay / 1000).toFixed(1)} 秒後用新的 Idempotency-Key 再試${raNote}（不會重送已釋放的那一次）。按 Ctrl-C 可結束。`);
      await sleepWithAbort(delay, getAbortSignal());
      idem = randomUUID();
      continue;
    }
    log('已確認此次請求未被接受（無收據、鏈上 nonce 未變、無結算交易）。將用同一個 Idempotency-Key 再送一次。');
  }
}


function resolveOfferIndexer(ctx, flags) {
  const raw = (typeof flags.indexer === 'string' && flags.indexer)
    || process.env.FLOP_INDEXER_URL
    || ctx?.net?.indexerUrl
    || defaultOfferIndexer(ctx?.net?.network);
  return raw ? String(raw).replace(/\/$/, '') : null;
}

function resolveDirectMiner(ctx, flags, { requireEndpoint = true } = {}) {
  const defaults = ctx.net.network === 'testnet' ? TESTNET_DIRECT_MINER : null;
  const miner = (typeof flags.miner === 'string' && flags.miner) || process.env.FLOP_MINER || defaults?.miner || null;
  const endpoint = (typeof flags.endpoint === 'string' && flags.endpoint) || process.env.FLOP_MINER_ENDPOINT || defaults?.endpoint || null;
  const model = (typeof flags.model === 'string' && flags.model) || process.env.FLOP_MODEL || defaults?.model || null;
  const modelHash = (typeof flags['model-hash'] === 'string' && flags['model-hash']) || process.env.FLOP_MODEL_HASH || null;
  const precision = flags.precision != null && flags.precision !== true ? flags.precision : (process.env.FLOP_PRECISION || null);
  const maxFlop = (typeof flags['max-flop'] === 'string' && flags['max-flop']) || process.env.FLOP_MAX_FLOP || defaults?.maxFlop || '0.9';
  const maxTokens = Number(flags['max-tokens'] || process.env.FLOP_MAX_TOKENS || defaults?.maxTokens || 600);
  const durationRaw = flags['max-duration'] || process.env.FLOP_MAX_DURATION;
  const durationSpecified = durationRaw != null && durationRaw !== '' && durationRaw !== true;
  const maxDurationBlocks = durationSpecified
    ? Number(durationRaw)
    : (defaults?.maxDurationBlocks || DEFAULT_MAX_DURATION_BLOCKS);
  if (durationSpecified && (!Number.isSafeInteger(maxDurationBlocks) || maxDurationBlocks <= 0)) {
    fail('--max-duration 必須是正整數，單位是區塊。', 7);
  }
  const indexerUrl = resolveOfferIndexer(ctx, flags);
  const missing = [
    !miner && '--miner 或 FLOP_MINER',
    requireEndpoint && !endpoint && '--endpoint 或 FLOP_MINER_ENDPOINT',
    !model && !modelHash && '--model、--model-hash 或 FLOP_MODEL',
  ].filter(Boolean);
  if (missing.length) {
    fail(`錢包直連推論需要指定礦工參數：${missing.join('、')}。測試網已內建 2026-12-01 驗證可用的 tensormesh 礦工，見 README。`, 7);
  }
  return {
    miner, endpoint, model, modelHash, precision, maxFlop, maxTokens,
    maxDurationBlocks, durationSpecified, indexerUrl,
  };
}

function resolveRpcWs(net) {
  const ws = net.rpcWs || process.env.FLOP_RPC_WS;
  if (!ws) {
    fail('這個網路沒有內建 RPC WebSocket，也不會自行猜測。請從官方文件填 FLOP_RPC_WS。測試網內建 wss://testnet.flop.network。', 8);
  }
  return ws;
}

async function connectDurableApi(ctx) {
  const requestTimeoutMs = Number(process.env.FLOP_RPC_REQUEST_TIMEOUT_MS || DEFAULT_RPC_REQUEST_TIMEOUT_MS);
  log(`連接 RPC WebSocket（請求逾時 ${requestTimeoutMs} ms）：${resolveRpcWs(ctx.net)}`);
  return createDurableApi({
    rpcWs: resolveRpcWs(ctx.net),
    genesisHash: ctx.net.genesisHash,
    requestTimeoutMs,
  });
}

function resolveChannelId(ctx, flags) {
  if (typeof flags.channel === 'string' && flags.channel) return hexChannelId(flags.channel);
  const state = loadState(ctx.stateFile);
  if (state.lastSessionChannelId) return hexChannelId(state.lastSessionChannelId);
  const intent = readSecretJson(sessionPaths(ctx).intent);
  if (intent?.channelId) return hexChannelId(intent.channelId);
  return null;
}

async function cmdSession(ctx, sub, flags) {
  const action = sub || 'run';
  if (action === 'run') return cmdSessionRun(ctx, flags);
  if (action === 'offers') return cmdSessionOffers(ctx, flags);
  if (action === 'expire') return cmdSessionExpire(ctx, flags);
  if (action === 'timeout') return cmdSessionTimeout(ctx, flags);
  fail(`未知的 session 子指令：${action}。可用 run、offers、expire、timeout。`, 1);
}

async function cmdSessionOffers(ctx, flags) {
  const miner = resolveDirectMiner(ctx, flags, { requireEndpoint: false });
  const indexerUrl = miner.indexerUrl;
  if (!indexerUrl) fail('缺少報價索引。請用 --indexer 或 FLOP_INDEXER_URL 指定。', 7);
  if (!ctx.net.rpcWs && !process.env.FLOP_RPC_WS) fail('這個網路沒有內建 RPC WebSocket。測試網請加 --network testnet。', 8);
  const asJson = Boolean(flags.json);
  const say = (m) => { if (!asJson) log(m); };
  say('這是唯讀查詢：不會簽名、不會開通道、也不會花錢。');
  say(`礦工：${miner.miner}`);
  say(`模型：${miner.modelHash || miner.model}，押金上限 ${miner.maxFlop} FLOP`);
  say(`報價索引：${indexerUrl}`);
  let api;
  try {
    api = await connectDurableApi(ctx);
    const { listVerifiedSpotOffers } = await import('./session-offers.mjs');
    const result = await listVerifiedSpotOffers({
      api,
      miner: miner.miner,
      model: miner.model,
      modelHash: miner.modelHash,
      precision: miner.precision,
      indexerUrl,
      maxFlop: miner.maxFlop,
    });
    if (asJson) {
      console.log(JSON.stringify(redact({
        ok: result.ok,
        code: result.code,
        requiredFlop: result.requiredFlop,
        maxFlop: result.maxFlopFlop,
        message: result.message,
        identity: result.identity && {
          registryModel: result.identity.registryModel,
          modelHashHex: result.identity.modelHashHex,
          precision: result.identity.precision,
          precisionName: result.identity.precisionName,
        },
        finalizedBlock: result.finalizedBlock,
        indexerUrl: result.indexerUrl,
        offers: result.offers,
      }), null, 2));
    } else {
      log(result.message);
      if (result.identity) {
        log(`模型身分：${result.identity.registryModel || miner.model}，hash=${result.identity.modelHashHex}，precision=${result.identity.precisionName}（${result.identity.precision}）`);
      }
      if (result.finalizedBlock) log(`已定案區塊：${result.finalizedBlock}`);
      const rows = result.offers || [];
      log(`有效未使用報價：${rows.length} 筆`);
      for (const row of rows.slice(0, 8)) {
        log(`  最低押金 ${row.minEscrowFlop} FLOP，max-duration ${row.maxDuration} 區塊，expiry ${row.expiry}，nonce ${row.nonce}`);
      }
    }
    if (!result.ok) process.exitCode = 2;
    return result;
  } finally {
    if (api) await api.disconnect().catch(() => {});
  }
}

async function cmdSessionRun(ctx, flags) {
  const info = requireWallet(ctx);
  const miner = resolveDirectMiner(ctx, flags);
  const via = flags.via && flags.via !== true ? String(flags.via) : 'force';
  if (via !== 'force') fail('目前只支援 --via force（錢包直連 force-open）。', 7);
  const prompt = (typeof flags.prompt === 'string' && flags.prompt) ? flags.prompt : 'Say hello in five words. /no_think';
  const paths = sessionPaths(ctx);

  log('準備用同一個錢包對獨立礦工做一次付費推理（via=force）。');
  log(`錢包：${info.address}`);
  log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  log(`礦工：${miner.miner}`);
  log(`端點：${miner.endpoint}`);
  const durationNote = miner.durationSpecified
    ? `${miner.maxDurationBlocks} 區塊（已指定）`
    : `${DEFAULT_MAX_DURATION_BLOCKS} 區塊（官方預設，礦工報價視窗）`;
  log(`模型：${miner.model}，押金上限 ${miner.maxFlop} FLOP，max-tokens=${miner.maxTokens}，max-duration=${durationNote}`);
  log('會先做 RPC 健康檢查：連續 3 次回應都在 15 秒內才開通道；等滿約 30 分鐘沒過就停止，不會花錢。通過後會先讀礦工報價，最低押金超過上限或沒有報價就中止，不送交易。forceOpen 只會送出一次。');

  const health = await waitForRpcHealth({
    rpcHttp: ctx.net.rpcHttp,
    rpcWs: resolveRpcWs(ctx.net),
    config: loadRpcHealthConfig(process.env),
    log: (m) => log(m),
  });
  if (!health.ok) {
    throw new RetryStopError(health.message, { exitCode: 2, code: health.code });
  }

  const uninstall = installProcessGuards((m) => log(m));
  let api;
  try {
    api = await connectDurableApi(ctx);
    const existing = readSecretJson(paths.intent);
    if (existing?.channelId) {
      const snap = await snapshotChannel(api, existing.channelId);
      const plan = recoveryForChannelState(snap.state);
      const channelId = hexChannelId(existing.channelId);
      const pub = publicIntentSummary(existing);
      if (snap.state === 'PendingAck' || snap.state === 'Open') {
        saveState(ctx.stateFile, { lastSessionStatus: snap.state === 'Open' ? 'opened' : 'pending_ack', lastSessionChannelId: channelId });
        throw new RetryStopError(
          `本機還有一次未結束的直連 session（channel ${pub.channelId}，鏈上狀態 ${snap.state}）。不會再送一次 forceOpen。${plan.reason}`,
          { exitCode: 5 },
        );
      }
      log(`本機復原檔對應的通道目前是 ${snap.state || 'Missing'}，可以開始新的一次。復原種子不會顯示。`);
    }

    const { pair } = await loadSigner(ctx);
    const result = await runDurableDirectSession({
      api,
      pair,
      ...miner,
      prompt,
      intentPath: paths.intent,
      verifiedPath: paths.verified,
      log: (m) => log(m),
    });
    saveState(ctx.stateFile, {
      lastSessionStatus: 'settled',
      lastSessionChannelId: result.channelId,
      lastSessionSettleTx: result.settleTx,
      lastSessionMiner: result.miner,
      lastSettlementTx: result.settleTx,
      lastSessionAt: nowTaipei(),
    });
    if (result.reply) log(`模型回覆摘要：${String(result.reply).replace(/\s+/g, ' ').slice(0, 400)}`);
    if (result.channelId) log(`channel：${result.channelId}`);
    if (result.settleTx) await printTxUrls(ctx.net, result.settleTx);
    const vouchers = await fetchVouchers(ctx.net, info.address);
    if (vouchers.ok) {
      const sum = summarizeVouchers(vouchers.json);
      log(`voucher API：目前 ${sum.count} 張（${ctx.net.explorerUrl}/api/accounts/${info.address}/vouchers）`);
    } else {
      log(`查詢 voucher 失敗：${describeHttpError(vouchers).text}`);
    }
    const acc = await explorerAccount(ctx.net, info.address);
    if (acc.ok && acc.json) log(`目前錢包餘額：${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP`);
    return result;
  } catch (err) {
    if (err instanceof RetryStopError) throw err;
    const intent = readSecretJson(paths.intent);
    const ch = hexChannelId(err?.channelId) || hexChannelId(intent?.channelId) || null;
    if (ch) saveState(ctx.stateFile, { lastSessionStatus: 'unknown', lastSessionChannelId: ch, lastSessionAt: nowTaipei() });
    const msg = String(err?.message ?? err).slice(0, 400);
    log(`直連推論沒有完成：${msg}${ch ? `（channel ${ch}）` : ''}。不會自動再送 forceOpen。礦工未 ack 時用 session expire；通道已 Open 且超過時限時用 session timeout。`);
    throw new RetryStopError(msg, { exitCode: err?.exitCode || 5, extra: err?.diagnostics ? redact(err.diagnostics) : undefined });
  } finally {
    if (api) await api.disconnect().catch(() => {});
    uninstall();
  }
}

async function cmdSessionExpire(ctx, flags) {
  return cmdSessionRecover(ctx, flags, 'expire');
}

async function cmdSessionTimeout(ctx, flags) {
  return cmdSessionRecover(ctx, flags, 'timeout');
}

async function cmdSessionRecover(ctx, flags, kind) {
  requireWallet(ctx);
  const channelId = resolveChannelId(ctx, flags);
  if (!channelId) fail('找不到 channel id。請用 --channel 指定，或先有一次留下本機復原檔的 session run。', 7);
  log(`準備對 channel ${channelId} 送一次 ${kind === 'expire' ? 'expireForceOpen' : 'timeout'}。只送一次，不會重試迴圈。`);
  const uninstall = installProcessGuards((m) => log(m));
  let api;
  try {
    api = await connectDurableApi(ctx);
    const { pair } = await loadSigner(ctx);
    const result = kind === 'expire'
      ? await expireForceOpen({ api, pair, channelId, log: (m) => log(m) })
      : await timeoutChannel({ api, pair, channelId, log: (m) => log(m) });
    if (!result.submitted) {
      log(result.reason || '目前狀態不需要送出這筆復原交易。');
      return result;
    }
    saveState(ctx.stateFile, {
      lastSessionStatus: kind === 'expire' ? 'expired' : 'timed_out',
      lastSessionChannelId: result.channelId,
      lastSessionRecoverTx: result.txHash,
      lastSettlementTx: result.txHash,
      lastSessionAt: nowTaipei(),
    });
    if (result.txHash) await printTxUrls(ctx.net, result.txHash);
    return result;
  } finally {
    if (api) await api.disconnect().catch(() => {});
    uninstall();
  }
}

async function cmdAll(ctx, flags) {
  log('開始完整流程（同一個目錄、同一個錢包）。暫時失敗會自動重試；確定無法進行的錯誤才會停止。推論在收據未確認前不會重送。');
  if (existsSync(ctx.keystore)) {
    log('發現既有 keystore，將重用，不會建立新錢包。');
    await cmdWallet(ctx, 'show');
  } else {
    await cmdWallet(ctx, 'create');
  }
  await cmdFund(ctx);
  const forceDirect = String(flags.via || '') === 'force' || (ctx.net.network === 'testnet' && !readGatewayKey(ctx));
  if (forceDirect) {
    log('測試網閘道若尚未開放錢包註冊，改走錢包直連付費推理（session run --via force）。forceOpen 只會送一次，不會進入重試迴圈。');
    await cmdSession(ctx, 'run', { ...flags, via: 'force' });
  } else {
    await cmdEnroll(ctx);
    await cmdInfer(ctx, flags);
  }
  log('完整流程結束，最後再輸出一次狀態。');
  await cmdStatus(ctx);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.flags.help || parsed.flags.h || parsed._[0] === 'help' || parsed._.length === 0) {
    console.log(usage());
    process.exit(parsed._.length === 0 ? 1 : 0);
  }
  abortController = installSignalHandlers({
    log: (msg) => log(msg),
    controller: abortController,
  });
  const cmd = parsed._[0];
  const sub = parsed._[1];
  const net = loadNetwork(parsed.flags.network);
  const needsWalletDir = !(cmd === 'session' && sub === 'offers');
  const ctx = needsWalletDir
    ? pathsFromFlags(parsed.flags, net)
    : { dir: null, keystore: null, passwordFile: null, gatewayKey: null, legacyKey: null, stateFile: null, net };
  ctx.net = net;

  log(ctx.dir
    ? `FLOP agent｜網路=${net.network}｜目錄=${ctx.dir}`
    : `FLOP agent｜網路=${net.network}｜session offers（不需要錢包目錄）`);
  if (['fund', 'enroll', 'infer', 'all'].includes(cmd) && String(parsed.flags.via || '') !== 'force' && cmd !== 'session') logRetrySettings();

  switch (cmd) {
    case 'wallet':
      await cmdWallet(ctx, sub || 'show');
      break;
    case 'fund':
      await cmdFund(ctx, parsed.flags);
      break;
    case 'enroll':
      await cmdEnroll(ctx);
      break;
    case 'infer':
      if (String(parsed.flags.via || '') === 'force') await cmdSession(ctx, 'run', parsed.flags);
      else await cmdInfer(ctx, parsed.flags);
      break;
    case 'session':
      await cmdSession(ctx, sub || 'run', parsed.flags);
      break;
    case 'status':
      await cmdStatus(ctx);
      break;
    case 'all':
      await cmdAll(ctx, parsed.flags);
      break;
    default:
      fail(`未知指令：${cmd}\n\n${usage()}`, 1);
  }
}

main().catch((err) => {
  if (isAbortError(err)) {
    log('已中止。');
    process.exit(130);
  }
  fail(err?.message || String(err), err?.exitCode || 1, err?.extra);
});
