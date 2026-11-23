/**
 * Retry helpers for flop-agent.mjs.
 * Secrets are never logged here. Ctrl-C aborts sleeps and stops the loop.
 */
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULTS = {
  max: 0,          // 0 = unlimited
  baseMs: 2000,
  maxMs: 60_000,
  jitter: true,
};

const ALREADY_FUNDED_RE = /already[_ ]?(funded|claimed|received|dripped|credited)|already has (a )?balance|already_funded|duplicate[_ ]?(claim|fund)|previously (funded|claimed)/i;
const FAUCET_LIMIT_RE = /daily[_ ]?(limit|cap|quota)|faucet[_ ]?(limit|cooldown|cap)|claim[_ ]?limit|cooldown|rate[_ ]?limit|try again (in|after|tomorrow)|24\s*h(ours)?|too many (claims|requests)|limit reached|quota (reached|exceeded)|already claimed today/i;
const ALREADY_ENROLLED_RE = /already[_ ]?enrolled|already[_ ]?registered|enrollment[_ ]?exists|wallet[_ ]?already|duplicate[_ ]?enroll/i;
const RETRY_CODE_RE = /^(wallet_enrollment_cap_reached|wallet_enrollment_unavailable|wallet_unfunded|no_live_offers|service_unavailable|temporarily_unavailable|try_again|timeout)$/i;

export class RetryableError extends Error {
  constructor(message, { retryAfterMs = null, extra = undefined, code = null } = {}) {
    super(message);
    this.name = 'RetryableError';
    this.retryable = true;
    this.retryAfterMs = retryAfterMs;
    this.extra = extra;
    this.code = code;
  }
}

export class RetryStopError extends Error {
  constructor(message, { exitCode = 1, extra = undefined, code = null } = {}) {
    super(message);
    this.name = 'RetryStopError';
    this.permanent = true;
    this.exitCode = exitCode;
    this.extra = extra;
    this.code = code;
  }
}

export function isAbortError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  if (err.aborted) return true;
  return /aborted|the operation was aborted/i.test(err.message || '');
}

export function parseEnvInt(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

export function loadRetryConfig(env = process.env) {
  const maxRaw = parseEnvInt(env, 'RETRY_MAX', DEFAULTS.max);
  const max = maxRaw < 0 ? 0 : maxRaw;
  let baseMs = parseEnvInt(env, 'RETRY_BASE_MS', DEFAULTS.baseMs);
  let maxMs = parseEnvInt(env, 'RETRY_MAX_MS', DEFAULTS.maxMs);
  if (!Number.isFinite(baseMs) || baseMs < 100) baseMs = DEFAULTS.baseMs;
  if (!Number.isFinite(maxMs) || maxMs < baseMs) maxMs = Math.max(baseMs, DEFAULTS.maxMs);
  const jitterVal = String(env.RETRY_JITTER ?? '1').toLowerCase();
  const jitter = !['0', 'false', 'off', 'no'].includes(jitterVal);
  return { max, baseMs, maxMs, jitter };
}

/**
 * Parse Retry-After (delta-seconds or HTTP date) into a millisecond delay.
 * Numeric values: treated as seconds unless they look like epoch ms/seconds.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 0) return null;
    if (value > 1e12) return Math.max(0, value - now);
    if (value > 1e9) return Math.max(0, value * 1000 - now);
    return Math.max(0, value * 1000);
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Number(s) * 1000);
  const date = Date.parse(s);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return null;
}

/**
 * Exponential backoff with optional equal jitter, capped at maxMs.
 * Retry-After is honored even when it exceeds maxMs.
 */
export function computeBackoffMs(attempt, cfg, retryAfterMs = null, random = Math.random) {
  const n = Math.max(1, Number(attempt) || 1);
  const exp = Math.min(n - 1, 16);
  let delay = Math.min(cfg.maxMs, cfg.baseMs * (2 ** exp));
  if (cfg.jitter !== false) {
    delay = Math.round(delay * (0.5 + random() * 0.5));
  }
  if (retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > delay) {
    delay = retryAfterMs;
  }
  return Math.max(0, Math.round(delay));
}

export function extractErrorCode(res) {
  const j = res?.json;
  if (!j || typeof j !== 'object') return null;
  const raw = j.error ?? j.reason ?? j.code ?? j.status ?? null;
  if (raw && typeof raw === 'object') return raw.code || raw.reason || raw.type || null;
  if (typeof raw === 'string' || typeof raw === 'number') return String(raw);
  return null;
}

export function extractRetryAfterMs(res, now = Date.now()) {
  const headers = res?.headers || {};
  const headerVal = headers['retry-after'] ?? headers['Retry-After'] ?? headers['RETRY-AFTER'];
  const bodyVal = res?.json?.retryAfterSeconds ?? res?.json?.retry_after ?? res?.json?.retryAfter
    ?? res?.json?.resetAt ?? res?.json?.reset_at ?? res?.json?.retryAt ?? res?.json?.retry_at
    ?? res?.json?.cooldownSeconds ?? res?.json?.cooldown_seconds ?? res?.json?.nextClaimAt;
  return parseRetryAfter(headerVal, now) ?? parseRetryAfter(bodyVal, now);
}

function combinedText(res, code) {
  const j = res?.json;
  const msg = j && typeof j === 'object'
    ? (j.message || j.detail || j.details || (typeof j.error === 'string' ? j.error : '') || '')
    : '';
  return `${code || ''} ${msg} ${res?.text || ''} ${res?.message || ''}`;
}

export function isAlreadyFunded(res) {
  const code = extractErrorCode(res);
  const text = combinedText(res, code);
  if (ALREADY_FUNDED_RE.test(code || '') || ALREADY_FUNDED_RE.test(text)) return true;
  return false;
}

export function isFaucetDailyLimit(res) {
  const code = extractErrorCode(res);
  const text = combinedText(res, code);
  if (/^(daily_limit|faucet_limit|faucet_cooldown|claim_limit|rate_limited)$/i.test(code || '')) return true;
  if (FAUCET_LIMIT_RE.test(code || '') || FAUCET_LIMIT_RE.test(text)) return true;
  return false;
}

export function isAlreadyEnrolled(res) {
  const status = res?.status;
  const code = extractErrorCode(res);
  const text = combinedText(res, code);
  if (status === 409) return true;
  if (/^(already_enrolled|already_registered|enrollment_exists|wallet_already_enrolled)$/i.test(code || '')) return true;
  if (ALREADY_ENROLLED_RE.test(code || '') || ALREADY_ENROLLED_RE.test(text)) return true;
  return false;
}

/**
 * Classify an HTTP-like result.
 * kind: 'ok' | 'skip' | 'retry' | 'wait-reset' | 'stop' | 'permanent'
 */
export function classifyHttp(res, { context = 'generic' } = {}) {
  const status = res?.status ?? 0;
  const code = extractErrorCode(res);
  const retryAfterMs = extractRetryAfterMs(res);
  const text = combinedText(res, code);

  if (context === 'health') {
    const bodyStatus = res?.json?.status;
    if (res?.ok && bodyStatus === 'ok') return { kind: 'ok', code, retryAfterMs: null };
    const reason = code || (res?.error === 'timeout' ? 'timeout' : null) || bodyStatus || (status ? `HTTP ${status}` : (res?.message || 'gateway unhealthy'));
    return { kind: 'retry', reason: String(reason), code, retryAfterMs, status };
  }

  if (context === 'faucet') {
    if (isAlreadyFunded(res)) return { kind: 'skip', reason: 'already funded', code, retryAfterMs, status };
    if (isFaucetDailyLimit(res)) {
      if (retryAfterMs != null) {
        return { kind: 'wait-reset', reason: 'faucet daily limit / cooldown', code, retryAfterMs, status };
      }
      return { kind: 'stop', reason: 'faucet daily limit / cooldown (no reset time given)', code, retryAfterMs: null, status };
    }
    if (res?.ok && res.json?.success !== false) return { kind: 'ok', code, retryAfterMs: null, status };
    if (res?.ok && res.json?.success === false) {
      return { kind: 'permanent', reason: code || 'faucet success=false', code, retryAfterMs, status };
    }
  }

  if (res?.ok) return { kind: 'ok', code, retryAfterMs: null, status };

  if (context === 'enroll' || context === 'challenge') {
    if (isAlreadyEnrolled(res)) return { kind: 'skip', reason: 'already enrolled', code, retryAfterMs, status };
  }

  if (status === 0 || res?.error === 'timeout' || res?.error) {
    const reason = res?.error === 'timeout' ? 'timeout' : (res?.message || res?.error || 'network error');
    return { kind: 'retry', reason: String(reason), code, retryAfterMs, status };
  }

  if (status === 429) {
    return { kind: 'retry', reason: 'HTTP 429', code, retryAfterMs, status };
  }

  if (status >= 500) {
    return { kind: 'retry', reason: `HTTP ${status}`, code, retryAfterMs, status };
  }

  // Transient business codes, including some 4xx (wallet_unfunded is often 403 + gateway lag).
  if (code && RETRY_CODE_RE.test(String(code))) {
    return { kind: 'retry', reason: String(code), code, retryAfterMs, status };
  }

  if (status >= 400 && status < 500) {
    return { kind: 'permanent', reason: `HTTP ${status}${code ? ` ${code}` : ''}`, code, retryAfterMs, status };
  }

  return { kind: 'retry', reason: (text || 'unknown error').slice(0, 200), code, retryAfterMs, status };
}

export function shouldRetryKind(kind) {
  return kind === 'retry' || kind === 'wait-reset';
}

/**
 * FLOP gateway receipt states: reserved, estimated, settled, released.
 * reserved/estimated = in flight (keep polling, never resend).
 * settled = success.
 * released = reservation dropped; typically a failed request with no channel and no charge.
 */
export function classifyReceiptState(receipt) {
  if (!receipt || typeof receipt !== 'object') return { kind: 'none', state: null, hasChannel: false };
  const st = String(receipt.state || receipt.status || receipt.settlementStatus || '').toLowerCase();
  const hasChannel = Boolean(receipt.channel_id || receipt.channelId);
  const settledSpend = receipt.settled_spend ?? receipt.settledSpend ?? null;
  const settledNum = settledSpend == null || settledSpend === '' ? null : Number(settledSpend);
  const hasTerminal = Boolean(receipt.terminal_event || receipt.terminalEvent);

  if (st === 'settled') return { kind: 'settled', state: st, hasChannel };
  if (['reserved', 'estimated', 'pending', 'processing', 'open'].includes(st)) {
    return { kind: 'pending', state: st, hasChannel };
  }
  if (st === 'released') {
    // A channel or a positive settled spend means we must not start another payment.
    if (hasChannel || (settledNum != null && settledNum > 0) || hasTerminal) {
      return { kind: 'terminal-failed', state: st, hasChannel };
    }
    return { kind: 'released', state: st, hasChannel };
  }
  if (['failed', 'rejected', 'error', 'cancelled', 'canceled'].includes(st)) {
    return { kind: 'terminal-failed', state: st, hasChannel };
  }
  if (!st) return { kind: 'unknown', state: st, hasChannel };
  return { kind: 'pending', state: st, hasChannel };
}


export async function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    err.aborted = true;
    throw err;
  }
  if (!ms || ms <= 0) return;
  try {
    await sleep(ms, { signal });
  } catch (err) {
    if (isAbortError(err)) {
      const e = new Error('aborted');
      e.name = 'AbortError';
      e.aborted = true;
      throw e;
    }
    throw err;
  }
}

/**
 * Retry `fn` on RetryableError (or errors marked retryable).
 * RETRY_MAX=0 means unlimited. Honors Retry-After. AbortSignal stops the loop.
 *
 * log(msg) is called with user-facing lines (no secrets).
 * nowTaipei() optional for scheduled-time text.
 */
export async function withRetry(label, fn, {
  config,
  signal,
  log = () => {},
  nowTaipei = () => new Date().toISOString(),
  logAttempts = 'on-retry',
  random = Math.random,
} = {}) {
  const cfg = config || loadRetryConfig();
  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      err.aborted = true;
      throw err;
    }
    attempt += 1;
    if (logAttempts === 'always') {
      log(`${label}：第 ${attempt} 次嘗試。`);
    }
    try {
      const result = await fn(attempt);
      return result;
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err?.permanent || err?.name === 'RetryStopError') throw err;
      const retryable = err?.retryable || err?.name === 'RetryableError' || err?.name === 'FetchError';
      if (!retryable) throw err;

      if (cfg.max > 0 && attempt >= cfg.max) {
        throw new RetryStopError(
          `${label} 已重試 ${attempt} 次仍未成功：${err.message}`,
          { exitCode: err.exitCode || 1, extra: err.extra, code: err.code },
        );
      }
      const delay = computeBackoffMs(attempt, cfg, err.retryAfterMs ?? null, random);
      const resume = new Date(Date.now() + delay);
      const when = typeof nowTaipei === 'function' ? formatWhen(resume, nowTaipei) : resume.toISOString();
      const after = err.retryAfterMs != null ? `（已遵守 Retry-After）` : '';
      log(`${label}：尚未成功（${err.message}）。第 ${attempt} 次嘗試結束，將在 ${(delay / 1000).toFixed(1)} 秒後重試${after}，預定 ${when}。按 Ctrl-C 可結束。`);
      await sleepWithAbort(delay, signal);
    }
  }
}

function formatWhen(date, nowTaipei) {
  try {
    const s = nowTaipei(date);
    return s || date.toISOString();
  } catch {
    return date.toISOString();
  }
}

/**
 * Install SIGINT/SIGTERM handlers that abort in-flight retries and exit cleanly.
 * Returns the AbortController. Safe to call once.
 */
export function installSignalHandlers({
  log = console.error,
  exit = (code) => process.exit(code),
  controller = new AbortController(),
} = {}) {
  const stop = (sig) => {
    try {
      log(`收到 ${sig}，正在結束，不會再重試。`);
    } catch {}
    try {
      if (!controller.signal.aborted) controller.abort();
    } catch {}
    exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  return controller;
}
