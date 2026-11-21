#!/usr/bin/env node
/**
 * FLOP agent helper — wallet, faucet, gateway enrollment, one inference, status.
 * Secrets are never printed. Official Devnet endpoints only; testnet URLs must
 * be supplied from official docs via environment variables.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = dirname(fileURLToPath(import.meta.url));
const TZ = 'Asia/Taipei';
const TIME_LABEL = '台北時間 (UTC+8)';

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
  explorerTxPath: '/transactions',
  explorerBlockPath: '/blocks',
  explorerAccountPath: '/account',
  ss58Format: 42,
  source: 'official docs / flop.network/llms.txt',
};

function nowTaipei() {
  const d = new Date();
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
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(d));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')} ${TIME_LABEL}`;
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
  fund             向官方匿名水龍頭申請 25 FLOP（餘額已滿 1 FLOP 則不會重送，避免 24 小時冷卻）。
  enroll           先檢查 /health，通過後簽 challenge 並註冊閘道。不會發推論。
  infer            用已註冊的閘道額度發恰好一次短推論，並等待收據結算。
  status           顯示餘額、閘道健康、額度（若已註冊）與最近收據。
  all              依序：重用或建立錢包 → 領水 → 註冊 → 一次推論 → 狀態。任何一步失敗就停止。
  help             顯示這段說明。

常用選項：
  --dir <路徑>         錢包與密鑰目錄（也可用環境變數 FLOP_DIR）
  --network <名稱>     預設 devnet。testnet 必須另外提供官方網址，腳本不會猜。
  --keystore <路徑>    既有加密 keystore（預設為目錄內 wallet.keystore.json）
  --prompt <文字>      infer 的提示，預設為一句簡短問候
  --timeout-ms <毫秒>  HTTP 逾時，預設 30000；推論請求預設 120000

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
      explorerUrl: (process.env.FLOP_EXPLORER_URL || DEVNET.explorerUrl).replace(/\/$/, ''),
      explorerTxPath: process.env.FLOP_EXPLORER_TX_PATH || DEVNET.explorerTxPath,
      explorerBlockPath: process.env.FLOP_EXPLORER_BLOCK_PATH || DEVNET.explorerBlockPath,
      explorerAccountPath: process.env.FLOP_EXPLORER_ACCOUNT_PATH || DEVNET.explorerAccountPath,
    };
  }
  if (network === 'testnet' || network === 'mainnet') {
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

function runFlop(args, { env = {}, secretLog } = {}) {
  const bin = flopBin();
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    cwd: ROOT,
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
  if (status === 429) return '請求過於頻繁。請等到 Retry-After（若有）再用同一個錢包重試，不要改開新錢包。';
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

function stopIfUnhealthy(health, action) {
  if (healthIsOk(health)) return;
  const sum = healthSummary(health);
  const hint = [];
  hint.push(`要先通過閘道 /health 才能${action}。`);
  hint.push(`目前健康檢查：HTTP ${sum.http || 0}，status=${sum.status}，connected=${sum.connected}`);
  if (sum.catalog) hint.push(`catalog=${JSON.stringify(redact(sum.catalog))}`);
  if (sum.status === 'timeout' || health.status === 524) hint.push('這次是逾時或 524，請稍後再試，不要改開新錢包。');
  fail(hint.join('\n'), 2, sum);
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
    log('此目錄還沒有閘道憑證，尚未完成 enroll。');
  }
  return { info, health, balanceFlop };
}

async function cmdFund(ctx) {
  const info = requireWallet(ctx);
  log(`準備為 ${info.address} 申請測試 FLOP。`);
  log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  const acc = await explorerAccount(ctx.net, info.address);
  if (acc.ok && acc.json) {
    const flop = Number(flopFromRaw(acc.json.balance ?? acc.json.free));
    log(`目前瀏覽器餘額：${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP`);
    if (flop >= 1) {
      log('餘額已達註冊門檻（至少 1 FLOP），不再向水龍頭重送，以免觸發同一地址 24 小時冷卻。');
      const state = loadState(ctx.stateFile);
      if (state.lastFaucetTx) await printTxUrls(ctx.net, state.lastFaucetTx);
      return { skipped: true, balance: flop, address: info.address };
    }
  }
  const limits = await http('GET', `${ctx.net.faucetUrl.replace(/\/$/, '')}/limits`, { timeoutMs: 20_000 });
  if (limits.ok && limits.json) {
    const st = limits.json.faucet?.status || limits.json.status;
    log(`水龍頭 limits：status=${st ?? '未知'}`);
    if (st && st !== 'open') log(`注意：水龍頭目前不是 open（${st}）。仍會嘗試一次申請，失敗則停止。`);
  }
  log(`正在 POST ${ctx.net.faucetUrl.replace(/\/$/, '')}/fund …`);
  const fund = await http('POST', `${ctx.net.faucetUrl.replace(/\/$/, '')}/fund`, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: { address: info.address },
    timeoutMs: 60_000,
  });
  if (!fund.ok || !fund.json?.success) {
    const d = describeHttpError(fund);
    const why = explainKnownError(d.code, d.status);
    fail(`水龍頭拒絕或失敗：${d.text}${why ? `\n${why}` : ''}\n請不要改開新錢包來回試。`, 6, d.body);
  }
  const txHash = fund.json.txHash || fund.json.tx_hash;
  log(`水龍頭回覆成功：${fund.json.amount ?? 25} FLOP，tier=${fund.json.tier ?? 'anonymous'}，status=${fund.json.status ?? 'n/a'}`);
  if (!txHash) log('回覆沒有 txHash，改以帳戶餘額確認。');
  let found = null;
  if (txHash) {
    for (let i = 0; i < 12; i++) {
      found = await lookupTx(ctx.net, txHash);
      if (found.tx) break;
      await sleep(3000);
    }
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
    } else {
      log(`已有交易哈希，但瀏覽器暫時查不到明細：${explorerTxUrl(ctx.net, txHash)}`);
      saveState(ctx.stateFile, { address: info.address, lastFaucetTx: txHash });
    }
  }
  let balance = null;
  for (let i = 0; i < 15; i++) {
    const again = await explorerAccount(ctx.net, info.address);
    if (again.ok && again.json && Number(flopFromRaw(again.json.balance ?? again.json.free)) > 0) {
      balance = flopFromRaw(again.json.balance ?? again.json.free);
      log(`到帳確認：瀏覽器餘額 ${balance} FLOP`);
      break;
    }
    await sleep(2000);
  }
  if (balance == null) log('尚未在瀏覽器看到餘額變化，請稍後執行 status 再查。');
  return { skipped: false, txHash, balance, address: info.address };
}

async function cmdEnroll(ctx) {
  const info = requireWallet(ctx);
  log(`準備為 ${info.address} 註冊閘道。註冊是 HTTP 發憑證，通常不會產生鏈上交易。`);
  const acc = await explorerAccount(ctx.net, info.address);
  if (acc.ok && acc.json) {
    log(`註冊前瀏覽器餘額：${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP（這是鏈上數字，閘道仍可能回報 wallet_unfunded）。`);
  }
  const health = await getHealth(ctx.net);
  stopIfUnhealthy(health, '註冊閘道');
  log('閘道 /health 正常，開始索取 challenge。');

  const { pair } = await loadSigner(ctx);
  const { u8aToHex, stringToU8a } = require('@polkadot/util');
  const challenge = await http('GET', `${ctx.net.apiUrl}/enroll/wallet/challenge?address=${encodeURIComponent(info.address)}`, { timeoutMs: 30_000 });
  writeSecretFile(join(ctx.dir, '.enroll-challenge.json'), { status: challenge.status, body: challenge.json || challenge.text });
  if (!challenge.ok || !challenge.json?.message) {
    const d = describeHttpError(challenge);
    fail(`取得 challenge 失敗：${d.text}`, 3, d.body);
  }
  const message = challenge.json.message;
  const signature = u8aToHex(pair.sign(stringToU8a(message)));
  const enroll = await http('POST', `${ctx.net.apiUrl}/enroll/wallet`, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: { address: info.address, message, signature },
    timeoutMs: 45_000,
  });
  writeSecretFile(join(ctx.dir, '.enroll-response.json'), { status: enroll.status, headers: enroll.headers, body: enroll.json || enroll.text });

  if (![200, 201].includes(enroll.status) || !enroll.json?.key) {
    const d = describeHttpError(enroll);
    const why = explainKnownError(d.code, d.status);
    const accAfter = await explorerAccount(ctx.net, info.address);
    const extra = [];
    if (accAfter.ok && accAfter.json) extra.push(`鏈上瀏覽器仍顯示 ${flopFromRaw(accAfter.json.balance ?? accAfter.json.free)} FLOP，nonce ${accAfter.json.nonce}。`);
    extra.push('此次註冊沒有鏈上交易。');
    fail(`閘道註冊失敗：${d.text}${why ? `\n${why}` : ''}\n${extra.join('\n')}`, 4, d.body);
  }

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
  const acc2 = await explorerAccount(ctx.net, info.address);
  if (acc2.ok && acc2.json) {
    log(`註冊後錢包 nonce 仍為 ${acc2.json.nonce}、txCount ${acc2.json.txCount ?? 'n/a'}（若沒變，代表沒有新的鏈上交易）。`);
  }
  return pub;
}

function pickTxHash(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return receipt.tx_hash || receipt.txHash || receipt.settlement_tx || receipt.settlementTx ||
    receipt.settlementTxHash || receipt.x_flop_receipt?.tx_hash || receipt.receipt?.tx_hash ||
    receipt.evidence?.tx_hash || null;
}

async function cmdInfer(ctx, flags) {
  const info = requireWallet(ctx);
  const key = readGatewayKey(ctx);
  if (!key) fail('還沒有閘道憑證。請先成功執行 enroll。', 5);
  const health = await getHealth(ctx.net);
  stopIfUnhealthy(health, '發推論');

  const me = await http('GET', `${ctx.net.apiUrl}/keys/me`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeoutMs: 20_000,
  });
  if (!me.ok || !me.json) {
    const d = describeHttpError(me);
    const why = explainKnownError(d.code, d.status);
    fail(`無法讀取閘道額度：${d.text}${why ? `\n${why}` : ''}`, 5, d.body);
  }
  if (me.json.expires_at && Date.now() > Number(me.json.expires_at)) {
    fail(`閘道額度已於 ${msToTaipei(me.json.expires_at)} 過期。重新註冊通常不能恢復過期額度。見 ${OFFICIAL_DOCS.issue6}`, 5, redact(me.json));
  }
  if (me.json.remaining_quota != null && Number(me.json.remaining_quota) <= 0) {
    fail('閘道額度已用完（remaining_quota ≤ 0）。不要重送付費請求來「再試一次」。', 5, redact(me.json));
  }

  const state = loadState(ctx.stateFile);
  const model = flags.model || me.json.scope?.model || me.json.model || state.model;
  if (!model) fail('不知道該用哪個模型。請重新 enroll，或用 --model 指定註冊回傳的模型。', 5);
  const prompt = (typeof flags.prompt === 'string' && flags.prompt) ? flags.prompt : 'Say hello in one short sentence.';
  const idem = randomUUID();
  const timeoutMs = Number(flags['timeout-ms'] || process.env.FLOP_INFER_TIMEOUT_MS || 120_000);
  log(`即將發恰好一次推論。模型：${model}，max_tokens=64，Idempotency-Key 已寫入本機公開檔。`);
  writePublicFile(join(ctx.dir, 'last-request-id.txt'), `${idem}\n`);
  saveState(ctx.stateFile, { lastRequestId: idem, model });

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

  if (!chat.ok) {
    const d = describeHttpError(chat);
    const why = explainKnownError(d.code, d.status);
    fail(`推論請求失敗：${d.text}${why ? `\n${why}` : ''}\nrequest_id=${idem}。若這是 524／逾時，請先跑 status 查收據，不要立刻再送一次。`, 5, d.body);
  }

  const reply = chat.json?.choices?.[0]?.message?.content ?? chat.json?.choices?.[0]?.text ?? null;
  if (reply) log(`模型回覆摘要：${String(reply).replace(/\s+/g, ' ').slice(0, 400)}`);
  else log('回應沒有可顯示的文字內容（完整內容已寫入 public-chat.json，已去掉祕密欄位）。');
  const receiptHint = chat.json?.x_flop_receipt || chat.json?.x_flop || null;
  if (receiptHint) log(`回應附帶收據資訊：${JSON.stringify(redact(receiptHint)).slice(0, 500)}`);

  log('開始輪詢收據（每 15 秒，最多 10 分鐘），直到 state=settled。');
  const deadline = Date.now() + 10 * 60 * 1000;
  let receipt = null;
  let lastState = null;
  while (Date.now() < deadline) {
    const rec = await http('GET', `${ctx.net.apiUrl}/keys/me/receipts/${encodeURIComponent(idem)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      timeoutMs: 20_000,
    });
    if (rec.ok && rec.json) {
      receipt = rec.json;
      lastState = receipt.state || receipt.status || receipt.settlementStatus;
      writePublicFile(join(ctx.dir, 'public-receipt.json'), redact(receipt));
      log(`收據狀態：${lastState || '未知'}`);
      if (String(lastState).toLowerCase() === 'settled') break;
    } else if (rec.status === 404) {
      const list = await http('GET', `${ctx.net.apiUrl}/keys/me/receipts`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        timeoutMs: 20_000,
      });
      const rows = Array.isArray(list.json) ? list.json : (list.json?.receipts || list.json?.data || []);
      const found = rows.find((r) => r.request_id === idem || r.requestId === idem || r.id === idem);
      if (found) {
        receipt = found;
        lastState = found.state || found.status || found.settlementStatus;
        writePublicFile(join(ctx.dir, 'public-receipt.json'), redact(found));
        log(`收據狀態（列表）：${lastState || '未知'}`);
        if (String(lastState).toLowerCase() === 'settled') break;
      } else {
        log('收據尚不存在，繼續等候。');
      }
    } else {
      log(`查收據暫時失敗：${describeHttpError(rec).text}`);
    }
    if (Date.now() + 15000 < deadline) await sleep(15000);
    else break;
  }

  const me2 = await http('GET', `${ctx.net.apiUrl}/keys/me`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    timeoutMs: 20_000,
  });
  if (me2.ok && me2.json) log(`推論後 remaining_quota：${me2.json.remaining_quota}`);

  const txHash = pickTxHash(receipt) || pickTxHash(receiptHint);
  if (txHash) {
    await printTxUrls(ctx.net, txHash);
    saveState(ctx.stateFile, { lastRequestId: idem, lastSettlementTx: txHash, lastReceiptState: lastState });
  } else if (String(lastState).toLowerCase() === 'settled') {
    log('收據已是 settled，但回傳裡沒有交易哈希。請用 status 再查，或到帳戶頁核對是否出現新交易。');
    log(`帳戶頁：${explorerAccountUrl(ctx.net, info.address)}`);
  } else {
    log(`在 10 分鐘內尚未等到 settled（目前：${lastState || '未知'}）。可用 status 繼續查同一個 request_id，不要自行再發一輪推論。`);
  }
  const acc = await explorerAccount(ctx.net, info.address);
  if (acc.ok && acc.json) log(`目前錢包餘額：${flopFromRaw(acc.json.balance ?? acc.json.free)} FLOP`);
  return { requestId: idem, state: lastState, reply, txHash };
}

async function cmdAll(ctx, flags) {
  log('開始完整流程（同一個目錄、同一個錢包）。任一步失敗就會停止。');
  if (existsSync(ctx.keystore)) {
    log('發現既有 keystore，將重用，不會建立新錢包。');
    await cmdWallet(ctx, 'show');
  } else {
    await cmdWallet(ctx, 'create');
  }
  await cmdFund(ctx);
  await cmdEnroll(ctx);
  await cmdInfer(ctx, flags);
  log('完整流程結束，最後再輸出一次狀態。');
  await cmdStatus(ctx);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.flags.help || parsed.flags.h || parsed._[0] === 'help' || parsed._.length === 0) {
    console.log(usage());
    process.exit(parsed._.length === 0 ? 1 : 0);
  }
  const cmd = parsed._[0];
  const sub = parsed._[1];
  const net = loadNetwork(parsed.flags.network);
  const ctx = pathsFromFlags(parsed.flags, net);
  ctx.net = net;

  log(`FLOP agent｜網路=${net.network}｜目錄=${ctx.dir}`);

  switch (cmd) {
    case 'wallet':
      await cmdWallet(ctx, sub || 'show');
      break;
    case 'fund':
      await cmdFund(ctx);
      break;
    case 'enroll':
      await cmdEnroll(ctx);
      break;
    case 'infer':
      await cmdInfer(ctx, parsed.flags);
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
  fail(err?.message || String(err), 1);
});
