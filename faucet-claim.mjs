/**
 * Testnet faucet claim loop: reuse one nonce until it reaches the queue or is paid.
 * Pure helpers plus a loop runner with injected I/O, so unit tests never touch a wallet.
 */
import { isAbortError } from './retry.mjs';

const DID_NOT_REACH_RE = /did not reach the faucet|claim queue is full|faucet_busy/i;
const QUEUED_RE = /\b(queued|accepted|pending|in[_ ]queue|enqueued)\b/i;
const UNKNOWN_RE = /OUTCOME_UNKNOWN|in flight|same nonce|may be in flight/i;
const NONCE_INVALID_RE = /nonce.{0,24}(expired|invalid|stale|reused)|(expired|invalid|stale|reused).{0,24}nonce|this nonce was already used/i;
const TRANSFER_DEAD_RE = /transfer_failed|transfer_preparation_failed/i;
const RATE_LIMIT_RE = /RATE_LIMITED|rate[_ -]?limit|too many requests|banned|blacklist|denylist|abuse|blocked by (the )?faucet/i;
const REFUSED_RE = /cooldown|ineligible|not eligible|spend required|already claimed|already[_ ]?(funded|claimed)|daily_cap|agent_daily_cap|denied|limit reached|quota (reached|exceeded)|rollover/i;

export const DEFAULT_EVERY_SECONDS = 5;
export const DEFAULT_MAX_HOURS = 6;
/** Default interval for in-flight submit watchdog logs. */
export const DEFAULT_WATCHDOG_MS = 30_000;
/** After aborting a stuck submit, wait this long for the child to exit. */
export const DEFAULT_SUBMIT_KILL_GRACE_MS = 5_000;
const defaultNowMs = () => Date.now();

export function truthyFlag(value) {
  if (value === true || value === '') return true;
  if (value == null || value === false) return false;
  const s = String(value).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function parsePositiveNumber(value, label) {
  if (value == null || value === true || value === false || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    const err = new Error(`${label} 必須是大於或等於 0 的數字（收到 ${value}）`);
    err.exitCode = 7;
    throw err;
  }
  return n;
}

export function parseFundLoopOptions(flags = {}) {
  const force = truthyFlag(flags.force);
  const everyRaw = parsePositiveNumber(flags.every, '--every');
  const maxHoursRaw = parsePositiveNumber(flags['max-hours'], '--max-hours');
  const looping = everyRaw != null || maxHoursRaw != null;
  const everySeconds = everyRaw != null ? everyRaw : (looping ? DEFAULT_EVERY_SECONDS : null);
  const maxHours = looping ? (maxHoursRaw != null ? maxHoursRaw : DEFAULT_MAX_HOURS) : null;
  return {
    force: force || looping,
    looping,
    everySeconds,
    everyMs: everySeconds != null ? Math.round(everySeconds * 1000) : null,
    maxHours,
    maxMs: maxHours != null ? Math.round(maxHours * 60 * 60 * 1000) : null,
    statusFile: flags['status-file'] ? String(flags['status-file']) : null,
  };
}

export function parseFlopCliJson(stdout, stderr) {
  for (const chunk of [stdout || '', stderr || '']) {
    const i = chunk.indexOf('{');
    const k = chunk.lastIndexOf('}');
    if (i < 0 || k <= i) continue;
    try { return JSON.parse(chunk.slice(i, k + 1)); } catch {}
  }
  return null;
}

export function extractTxHash(json) {
  if (!json || typeof json !== 'object') return null;
  return json.txHash || json.tx_hash || json.transaction?.hash || null;
}

export function extractRetryAfterMs(json, headers) {
  const candidates = [
    json?.retry_after_seconds,
    json?.retryAfterSeconds,
    json?.retry_after,
    json?.retryAfter,
    headers?.['retry-after'],
    headers?.['Retry-After'],
  ];
  for (const raw of candidates) {
    if (raw == null || raw === '') continue;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw > 1e11 ? Math.max(0, raw - Date.now()) : Math.max(0, Math.round(raw * 1000));
    }
    const s = String(raw).trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.round(Number(s) * 1000));
    const at = Date.parse(s);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  return 0;
}

function blobOf(json) {
  if (!json || typeof json !== 'object') return '';
  return [json.code, json.reason, json.action, json.error, json.message, json.next, json.state, json.status]
    .filter((v) => v != null && v !== '')
    .map((v) => String(v))
    .join(' ');
}

export function describeFaucetLimits(json) {
  const agent = json?.faucet?.agent || json?.agent || null;
  const minimumRefillSpendFlop = agent?.minimumRefillSpendFlop ?? json?.minimumRefillSpendFlop ?? null;
  const refillFlop = agent?.refillFlop ?? null;
  const rolling24HourCapFlop = agent?.rolling24HourCapFlop ?? null;
  let message = null;
  if (minimumRefillSpendFlop != null && minimumRefillSpendFlop !== '') {
    const refill = refillFlop != null ? `${refillFlop} FLOP` : '10 FLOP';
    message = `要領每日 refill（${refill}），此錢包至少要先花過 ${minimumRefillSpendFlop} FLOP（minimumRefillSpendFlop）。`;
  }
  return { minimumRefillSpendFlop, refillFlop, rolling24HourCapFlop, message };
}

export function classifyFaucetClaim(json, httpStatus, extras = {}) {
  const code = json?.code || json?.reason || (typeof json?.error === 'string' ? json.error : null) || null;
  const http = Number(json?.status || httpStatus || 0) || 0;
  const msg = String(json?.message || json?.error || '');
  const blob = `${blobOf(json)} ${extras.error || ''} ${extras.message || ''}`;
  const txHash = extractTxHash(json);
  const retryAfterMs = extractRetryAfterMs(json, extras.headers);

  const base = {
    code,
    http,
    msg,
    txHash,
    retryAfterMs,
    amount: json?.amount ?? json?.grantFlop ?? json?.granted ?? null,
    reason: json?.reason || null,
    action: json?.action || null,
    outcome: json?.outcome || null,
  };

  if (txHash && json?.ok !== false) {
    return { ...base, kind: 'paid', stop: true, reuseNonce: true, freshNonce: false };
  }

  if (http === 429 || (RATE_LIMIT_RE.test(blob) && !DID_NOT_REACH_RE.test(blob))) {
    return { ...base, kind: 'rate_limited', stop: true, reuseNonce: true, freshNonce: false };
  }

  if (NONCE_INVALID_RE.test(blob) || TRANSFER_DEAD_RE.test(blob)) {
    return { ...base, kind: 'nonce_invalid', stop: false, reuseNonce: false, freshNonce: true };
  }

  if (DID_NOT_REACH_RE.test(blob) || extras.didNotReach) {
    // CLI 0.10.5+: faucet_busy / "did not reach the faucet" is FAUCET_REFUSED and
    // may already have consumed this nonce, so the next try signs a higher one.
    return { ...base, kind: 'did_not_reach', stop: false, reuseNonce: false, freshNonce: true };
  }

  if (http === 202 || (json?.ok === true && !txHash) || (QUEUED_RE.test(blob) && !DID_NOT_REACH_RE.test(blob))) {
    return { ...base, kind: 'queued', stop: false, reuseNonce: true, freshNonce: false };
  }

  if (
    http === 400 || http === 401 || http === 403 || http === 409 || http === 422
    || REFUSED_RE.test(blob)
  ) {
    // 403/401 with an abuse message already matched rate_limited above.
    return { ...base, kind: 'refused', stop: true, reuseNonce: false, freshNonce: false };
  }

  if (
    !json
    || extras.timeout
    || extras.parseError
    || http === 503
    || code === 'FAUCET_OUTCOME_UNKNOWN'
    || code === 'FAUCET_UNAVAILABLE'
    || UNKNOWN_RE.test(blob)
  ) {
    return { ...base, kind: 'unknown', stop: false, reuseNonce: true, freshNonce: false };
  }

  if (json?.ok === false) {
    return { ...base, kind: 'unknown', stop: false, reuseNonce: true, freshNonce: false };
  }

  return { ...base, kind: 'unknown', stop: false, reuseNonce: true, freshNonce: false };
}

export function waitMsForAttempt({ everyMs = 0, retryAfterMs = 0, remainingMs = Infinity } = {}) {
  const need = Math.max(0, Number(everyMs) || 0, Number(retryAfterMs) || 0);
  const remaining = remainingMs == null ? Infinity : Number(remainingMs);
  if (!Number.isFinite(remaining)) return need;
  return Math.max(0, Math.min(need, Math.max(0, remaining)));
}

export function nextHigherNonce(currentNonce, proposed) {
  const current = String(currentNonce);
  const cand = proposed == null || proposed === '' ? null : String(proposed);
  try {
    const cur = BigInt(current);
    let next;
    if (cand != null) {
      try { next = BigInt(cand); }
      catch { next = cur + 1n; }
    } else {
      next = cur + 1n;
    }
    return String(next > cur ? next : cur + 1n);
  } catch {
    return cand != null && cand !== current ? cand : `${current}-next`;
  }
}

export function decideNonce(currentNonce, classification, newNonceFn) {
  if (classification?.freshNonce) {
    const proposed = typeof newNonceFn === 'function' ? newNonceFn() : newNonceFn;
    return { nonce: nextHigherNonce(currentNonce, proposed), rotated: true };
  }
  return { nonce: String(currentNonce), rotated: false };
}

/**
 * Drive one signed claim until paid, refused, rate-limited, aborted, or the time cap.
 * submitClaim(nonce, { signal, timeoutMs }) must return
 * { json, status, headers, error, timeout, parseError }.
 * Each submit is raced against the remaining --max-hours budget; a stuck claim
 * is aborted and the loop stops with stopReason "max_time".
 */
export async function runFaucetClaimLoop({
  submitClaim,
  loadNonce,
  saveNonce,
  newNonce,
  nowMs = defaultNowMs,
  everyMs = DEFAULT_EVERY_SECONDS * 1000,
  maxMs = DEFAULT_MAX_HOURS * 60 * 60 * 1000,
  signal,
  sleepFn,
  onAttempt,
  onAttemptStart,
  onWatchdog,
  watchdogMs = 0,
  killGraceMs = DEFAULT_SUBMIT_KILL_GRACE_MS,
  raceDeadline,
} = {}) {
  if (typeof submitClaim !== 'function') throw new Error('submitClaim is required');
  if (typeof newNonce !== 'function') throw new Error('newNonce is required');
  const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const shouldRaceDeadline = raceDeadline ?? (nowMs === defaultNowMs);
  const startedMs = nowMs();
  let nonce = (loadNonce && loadNonce()) || newNonce();
  nonce = String(nonce);
  if (saveNonce) saveNonce(nonce);
  let attempts = 0;
  let phase = 'submitting';
  let last = null;

  while (true) {
    if (signal?.aborted) {
      return finish('aborted', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
    }
    const elapsed = nowMs() - startedMs;
    if (elapsed >= maxMs) {
      return finish('max_time', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
    }

    const remainingMs = maxMs - elapsed;
    attempts += 1;

    if (typeof onAttemptStart === 'function') {
      await onAttemptStart({
        attempt: attempts,
        nonce,
        elapsedMs: elapsed,
        remainingMs,
      });
    }

    let res;
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    let watchdogTimer = null;
    if (watchdogMs > 0 && typeof onWatchdog === 'function') {
      const attemptStartedMs = nowMs();
      watchdogTimer = setInterval(() => {
        try {
          onWatchdog({
            attempt: attempts,
            nonce,
            waitedMs: nowMs() - attemptStartedMs,
            remainingMs: maxMs - (nowMs() - startedMs),
          });
        } catch {}
      }, watchdogMs);
      watchdogTimer.unref?.();
    }

    const submitP = Promise.resolve().then(() => submitClaim(nonce, {
      signal: ac.signal,
      timeoutMs: remainingMs,
    }));

    const settleAfterAbort = async () => {
      const cap = Math.max(0, Number(killGraceMs) || 0) + 2_000;
      let settled = null;
      try {
        settled = await Promise.race([
          submitP,
          new Promise((resolve) => setTimeout(() => resolve({ __stillPending: true }), cap)),
        ]);
      } catch {
        settled = null;
      }
      return settled && !settled.__stillPending ? settled : null;
    };

    try {
      if (signal?.aborted) {
        ac.abort();
        return finish('aborted', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
      }

      if (shouldRaceDeadline) {
        const raced = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            ac.abort();
            resolve({ __maxTime: true });
          }, Math.max(0, remainingMs));
          submitP.then(
            (value) => { clearTimeout(timer); resolve({ value }); },
            (err) => { clearTimeout(timer); reject(err); },
          );
        });
        if (raced?.__maxTime) {
          const late = await settleAfterAbort();
          // A result that arrived at the same moment as the deadline is still classified.
          if (late && !late.__maxTime) {
            res = late;
          } else {
            return finish('max_time', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
          }
        } else {
          res = raced.value;
        }
      } else {
        // Fake clocks skip the real-time race; classify the result first so a
        // just-in-time paid / refused / 429 response is not dropped.
        res = await submitP;
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        if (nowMs() - startedMs >= maxMs) {
          return finish('max_time', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
        }
        return finish('aborted', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
      }
      res = { json: null, status: 0, error: err?.message || String(err), parseError: true };
    } finally {
      if (watchdogTimer) clearInterval(watchdogTimer);
      signal?.removeEventListener('abort', onParentAbort);
    }

    const cls = classifyFaucetClaim(res?.json, res?.status, res || {});
    last = { ...cls, attempt: attempts, nonce };
    const decided = decideNonce(nonce, cls, newNonce);
    if (decided.rotated) {
      nonce = decided.nonce;
      if (saveNonce) saveNonce(nonce);
      phase = 'submitting';
    } else if (cls.kind === 'queued' || cls.kind === 'unknown') {
      phase = 'polling';
    } else if (!cls.stop) {
      phase = 'retrying';
    }

    if (typeof onAttempt === 'function') {
      await onAttempt({
        attempt: attempts,
        nonce: decided.rotated ? decided.nonce : nonce,
        submittedNonce: last.nonce,
        rotated: decided.rotated,
        phase: cls.stop ? (cls.kind === 'paid' ? 'paid' : 'stopped') : phase,
        classification: cls,
        elapsedMs: nowMs() - startedMs,
      });
    }

    if (cls.stop) {
      if (saveNonce) saveNonce(cls.kind === 'paid' || cls.kind === 'refused' ? null : nonce);
      return finish(cls.kind === 'paid' ? 'paid' : cls.kind, {
        startedMs, nowMs, attempts, nonce: last.nonce, phase: cls.kind === 'paid' ? 'paid' : 'stopped', last, paid: cls.kind === 'paid',
      });
    }

    const remainingAfterMs = maxMs - (nowMs() - startedMs);
    if (remainingAfterMs <= 0) {
      return finish('max_time', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
    }
    const wait = waitMsForAttempt({ everyMs, retryAfterMs: cls.retryAfterMs, remainingMs: remainingAfterMs });
    if (wait > 0) {
      try {
        await sleep(wait, signal);
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          return finish('aborted', { startedMs, nowMs, attempts, nonce, phase, last, paid: false });
        }
        throw err;
      }
    }
    nonce = decided.nonce;
  }
}

function finish(stopReason, { startedMs, nowMs, attempts, nonce, phase, last, paid }) {
  return {
    stopReason,
    paid: Boolean(paid),
    attempts,
    nonce,
    phase,
    txHash: last?.txHash || null,
    amount: last?.amount ?? null,
    last,
    elapsedMs: nowMs() - startedMs,
  };
}
