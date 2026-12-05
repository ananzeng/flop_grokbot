/**
 * Spawn a child process that always settles.
 * At the timeout (or on abort): SIGTERM, then SIGKILL after a short grace period.
 * The child is started in its own process group so grandchildren are killed too
 * when the platform allows it.
 */
import { spawn } from 'node:child_process';

export const DEFAULT_SIGKILL_GRACE_MS = 5_000;
/** If SIGKILL still does not reap the child, resolve anyway after this extra wait. */
export const DEFAULT_FORCE_RESOLVE_MS = 2_000;

function toTimedOutError(message = 'spawn timed out') {
  const err = new Error(message);
  err.code = 'ETIMEDOUT';
  err.errno = 'ETIMEDOUT';
  err.syscall = 'spawn';
  return err;
}

/**
 * Kill a process group first (negative pid), then the child itself if that fails.
 */
export function killProcessTree(child, signal) {
  const pid = child?.pid;
  if (!pid) return false;
  let sent = false;
  try {
    process.kill(-pid, signal);
    sent = true;
  } catch {
    // Not a group leader, or the platform cannot signal a group.
  }
  try {
    child.kill(signal);
    sent = true;
  } catch {
    try {
      process.kill(pid, signal);
      sent = true;
    } catch {
      // Already gone.
    }
  }
  return sent;
}

/**
 * @param {string} command
 * @param {string[]} [args]
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.cwd]
 * @param {number} [options.timeout]  milliseconds; 0 / omitted means no timer (still abortable)
 * @param {number} [options.killGraceMs]
 * @param {number} [options.forceResolveMs]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxBuffer]
 * @returns {Promise<{ pid: number|undefined, status: number|null, signal: string|null, stdout: string, stderr: string, error: Error|null, timedOut: boolean, killed: boolean }>}
 */
export function spawnWithTimeout(command, args = [], {
  env,
  cwd,
  timeout = 0,
  killGraceMs = DEFAULT_SIGKILL_GRACE_MS,
  forceResolveMs = DEFAULT_FORCE_RESOLVE_MS,
  signal,
  maxBuffer = 8 * 1024 * 1024,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    let lastSignal = null;
    let termTimer = null;
    let killTimer = null;
    let forceTimer = null;
    let child;
    let onAbort = null;

    const finish = ({ status = null, exitSignal = null, error = null } = {}) => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      const err = error || (timedOut ? toTimedOutError() : null);
      resolve({
        pid: child?.pid,
        status,
        signal: exitSignal || lastSignal || null,
        stdout,
        stderr,
        error: err,
        timedOut,
        killed,
      });
    };

    const startKillSequence = (reason) => {
      if (settled) return;
      if (reason === 'timeout') timedOut = true;
      if (killed) return;
      killed = true;
      lastSignal = 'SIGTERM';
      killProcessTree(child, 'SIGTERM');
      const grace = Math.max(0, Number(killGraceMs) || 0);
      killTimer = setTimeout(() => {
        if (settled) return;
        lastSignal = 'SIGKILL';
        killProcessTree(child, 'SIGKILL');
        const extra = Math.max(0, Number(forceResolveMs) || 0);
        if (extra > 0) {
          forceTimer = setTimeout(() => {
            finish({
              status: null,
              exitSignal: 'SIGKILL',
              error: timedOut ? toTimedOutError() : new Error('spawn aborted'),
            });
          }, extra);
        }
      }, grace);
    };

    onAbort = () => startKillSequence('abort');

    try {
      child = spawn(command, args, {
        cwd,
        env: env ? { ...env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (err) {
      finish({ error: err });
      return;
    }

    const takeChunk = (kind, chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (kind === 'stdout') stdout += text;
      else stderr += text;
      if (stdout.length + stderr.length > maxBuffer) {
        const err = new Error('stdout / stderr maxBuffer exceeded');
        err.code = 'ENOBUFS';
        startKillSequence('buffer');
        // Keep the error on the eventual result by finishing only on close,
        // but if close never comes the force timer will still settle.
        child._maxBufferError = err;
      }
    };

    child.stdout?.on('data', (c) => takeChunk('stdout', c));
    child.stderr?.on('data', (c) => takeChunk('stderr', c));

    child.on('error', (err) => {
      finish({ error: err, status: null });
    });

    child.on('close', (status, exitSignal) => {
      const error = child._maxBufferError || null;
      finish({
        status: status == null ? null : status,
        exitSignal: exitSignal || null,
        error: error || (timedOut ? toTimedOutError() : null),
      });
    });

    const timeoutMs = Number(timeout) || 0;
    if (timeoutMs > 0) {
      termTimer = setTimeout(() => startKillSequence('timeout'), timeoutMs);
    }
    if (signal) {
      if (signal.aborted) startKillSequence('abort');
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
