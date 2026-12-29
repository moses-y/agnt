import { spawn } from '../../security/toolProcess.js';

export const DEFAULT_EXIT_DRAIN_GRACE_MS = 250;
export const DEFAULT_MAX_EXIT_DRAIN_MS = 2000;
export const DEFAULT_KILL_GRACE_MS = 1500;

/**
 * Decode accumulated stream chunks as strict UTF-8, falling back to lossless
 * latin1 when a native Windows tool emits OS-codepage bytes.
 * @param {Buffer[]} chunks
 * @returns {string}
 */
export function decodeStreamChunks(chunks) {
  if (!chunks || chunks.length === 0) return '';
  const buf = Buffer.concat(chunks);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

/**
 * Terminate a spawned process and its child tree on Windows (`taskkill /T /F`)
 * or signal it with SIGTERM -> SIGKILL escalation on POSIX.
 */
export function killProcessTree(childProcess, { platform = process.platform, spawnFn = spawn } = {}) {
  const pid = childProcess?.pid;
  if (!pid) return;
  if (platform === 'win32') {
    try {
      spawnFn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      try { childProcess.kill('SIGKILL'); } catch { /* already gone */ }
    }
    return;
  }
  try { childProcess.kill('SIGTERM'); } catch { /* already gone */ }
  const escalate = setTimeout(() => {
    try { childProcess.kill('SIGKILL'); } catch { /* already gone */ }
  }, 5000);
  if (typeof escalate.unref === 'function') escalate.unref();
}

/**
 * Wait for a spawned child process with three guarantees:
 * 1. Inherited stdio handles held by a detached grandchild (e.g. Windows
 *    Start-Process or backgrounded daemons) never wedge the call past shell
 *    exit — after `exit`, output drains while active and settles once idle.
 * 2. A timeout always terminates the process tree AND settles within
 *    `timeoutMs + killGraceMs`, even if a detached child keeps pipes open.
 * 3. `abortSignal` terminates the process tree and settles promptly.
 */
export function runManagedProcess(
  childProcess,
  {
    timeoutMs = 0,
    abortSignal = null,
    exitDrainGraceMs = DEFAULT_EXIT_DRAIN_GRACE_MS,
    maxExitDrainMs = DEFAULT_MAX_EXIT_DRAIN_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    killTree = (cp) => killProcessTree(cp),
  } = {},
) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];

    let settled = false;
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let timedOut = false;
    let cancelled = false;
    let detachedHandlesHeld = false;

    let timeoutId = null;
    let exitDrainTimer = null;
    let maxExitDrainTimer = null;
    let killGraceTimer = null;

    const clearAllTimers = () => {
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
      if (maxExitDrainTimer) { clearTimeout(maxExitDrainTimer); maxExitDrainTimer = null; }
      if (killGraceTimer) { clearTimeout(killGraceTimer); killGraceTimer = null; }
    };

    const destroyPipes = () => {
      try { childProcess.stdout?.destroy(); } catch { /* ignore */ }
      try { childProcess.stderr?.destroy(); } catch { /* ignore */ }
    };

    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      abortSignal?.removeEventListener('abort', onAbort);
      resolve({
        code: outcome.code ?? exitCode,
        signal: outcome.signal ?? exitSignal,
        timedOut,
        cancelled,
        detachedHandlesHeld,
        error: outcome.error || null,
        stdout: decodeStreamChunks(stdoutChunks),
        stderr: decodeStreamChunks(stderrChunks),
      });
    };

    const scheduleExitDrain = () => {
      if (settled || !exited) return;
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      exitDrainTimer = setTimeout(() => {
        if (settled) return;
        detachedHandlesHeld = true;
        destroyPipes();
        settle({ code: exitCode, signal: exitSignal });
      }, exitDrainGraceMs);
      if (typeof exitDrainTimer.unref === 'function') exitDrainTimer.unref();
    };

    const scheduleForcedKillSettle = () => {
      if (settled || killGraceTimer) return;
      killGraceTimer = setTimeout(() => {
        if (settled) return;
        detachedHandlesHeld = true;
        destroyPipes();
        settle({ code: exitCode, signal: exitSignal });
      }, killGraceMs);
      if (typeof killGraceTimer.unref === 'function') killGraceTimer.unref();
    };

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (!exited) killTree(childProcess);
      scheduleForcedKillSettle();
    };

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
      }
    }

    if (timeoutMs > 0 && !cancelled) {
      timeoutId = setTimeout(() => {
        if (settled || exited) return;
        timedOut = true;
        killTree(childProcess);
        scheduleForcedKillSettle();
      }, timeoutMs);
      if (typeof timeoutId.unref === 'function') timeoutId.unref();
    }

    childProcess.stdout?.on('data', (data) => {
      if (settled) return;
      stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      if (exited) scheduleExitDrain();
    });

    childProcess.stderr?.on('data', (data) => {
      if (settled) return;
      stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      if (exited) scheduleExitDrain();
    });

    childProcess.on('error', (err) => {
      settle({ error: err });
    });

    childProcess.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      if (settled) return;
      scheduleExitDrain();
      if (!maxExitDrainTimer) {
        maxExitDrainTimer = setTimeout(() => {
          if (settled) return;
          detachedHandlesHeld = true;
          destroyPipes();
          settle({ code: exitCode, signal: exitSignal });
        }, maxExitDrainMs);
        if (typeof maxExitDrainTimer.unref === 'function') maxExitDrainTimer.unref();
      }
    });

    childProcess.on('close', (code, signal) => {
      settle({ code, signal });
    });
  });
}

/**
 * Normalize timeoutMs / timeout alias for shell and file execution tools.
 * When `isAsyncToolExecution` is true and no explicit timeout was passed,
 * disable the short sync default so background jobs are not silently killed
 * at 60s/120s (Stop still terminates the process tree via abortSignal).
 */
export function resolveExecutionTimeoutMs({ timeoutMs, timeout, defaultMs, isAsyncToolExecution = false }) {
  const rawTimeout = timeoutMs !== undefined ? timeoutMs : timeout;
  if (rawTimeout === undefined) {
    return isAsyncToolExecution ? 0 : defaultMs;
  }
  const parsedTimeout = Number(rawTimeout);
  return Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 0;
}
