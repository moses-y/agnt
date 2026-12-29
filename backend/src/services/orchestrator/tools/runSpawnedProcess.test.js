import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import {
  runManagedProcess,
  resolveExecutionTimeoutMs,
  decodeStreamChunks,
} from './runSpawnedProcess.js';
import { execTools } from './execTools.js';

function createFakeChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroyed = false;
  child.stderr.destroyed = false;
  child.stdout.destroy = vi.fn(() => { child.stdout.destroyed = true; });
  child.stderr.destroy = vi.fn(() => { child.stderr.destroyed = true; });
  child.kill = vi.fn();
  return child;
}

describe('resolveExecutionTimeoutMs', () => {
  it('applies sync default when timeout is omitted', () => {
    expect(resolveExecutionTimeoutMs({ defaultMs: 120000, isAsyncToolExecution: false })).toBe(120000);
    expect(resolveExecutionTimeoutMs({ defaultMs: 60000 })).toBe(60000);
  });

  it('disables the short sync default when running via _executeAsync without an explicit timeout', () => {
    expect(resolveExecutionTimeoutMs({ defaultMs: 120000, isAsyncToolExecution: true })).toBe(0);
    expect(resolveExecutionTimeoutMs({ defaultMs: 60000, isAsyncToolExecution: true })).toBe(0);
  });

  it('honors explicit timeoutMs or timeout alias in both sync and async modes', () => {
    expect(resolveExecutionTimeoutMs({ timeoutMs: 45000, defaultMs: 120000, isAsyncToolExecution: true })).toBe(45000);
    expect(resolveExecutionTimeoutMs({ timeout: 30000, defaultMs: 120000, isAsyncToolExecution: false })).toBe(30000);
    expect(resolveExecutionTimeoutMs({ timeoutMs: 10000, timeout: 30000, defaultMs: 120000 })).toBe(10000);
    expect(resolveExecutionTimeoutMs({ timeoutMs: 0, defaultMs: 120000, isAsyncToolExecution: false })).toBe(0);
    expect(resolveExecutionTimeoutMs({ timeoutMs: -5, defaultMs: 120000, isAsyncToolExecution: false })).toBe(0);
  });
});

describe('decodeStreamChunks', () => {
  it('decodes valid UTF-8 and falls back to latin1 for non-UTF-8 bytes', () => {
    expect(decodeStreamChunks([Buffer.from('hello '), Buffer.from('world')])).toBe('hello world');
    expect(decodeStreamChunks([Buffer.from([0x80, 0xff])])).toBe('\u0080\u00ff');
    expect(decodeStreamChunks([])).toBe('');
  });
});

describe('runManagedProcess', () => {
  it('settles cleanly after exit even when a detached grandchild holds stdio handles open (no close event)', async () => {
    const child = createFakeChild();
    const killTree = vi.fn();
    const pending = runManagedProcess(child, {
      timeoutMs: 5000,
      exitDrainGraceMs: 40,
      maxExitDrainMs: 200,
      killTree,
    });

    child.stdout.emit('data', Buffer.from('STARTED_PID=9999\n{"ok":true}\n'));
    child.emit('exit', 0, null);
    // Intentionally never emit 'close' — simulates Windows Start-Process inheriting pipe handles.

    const outcome = await pending;
    expect(outcome.code).toBe(0);
    expect(outcome.timedOut).toBe(false);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.detachedHandlesHeld).toBe(true);
    expect(outcome.stdout).toContain('STARTED_PID=9999');
    expect(killTree).not.toHaveBeenCalled();
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('caps post-exit draining when a detached grandchild keeps streaming noise', async () => {
    const child = createFakeChild();
    const pending = runManagedProcess(child, {
      timeoutMs: 5000,
      exitDrainGraceMs: 40,
      maxExitDrainMs: 120,
      killTree: vi.fn(),
    });

    child.emit('exit', 0, null);
    const spammer = setInterval(() => {
      if (!child.stdout.destroyed) child.stdout.emit('data', Buffer.from('tick\n'));
    }, 15);

    try {
      const outcome = await pending;
      expect(outcome.code).toBe(0);
      expect(outcome.timedOut).toBe(false);
      expect(outcome.detachedHandlesHeld).toBe(true);
      expect(outcome.stdout).toContain('tick');
    } finally {
      clearInterval(spammer);
    }
  });

  it('forces timeout settlement within timeoutMs + killGraceMs even when close never fires', async () => {
    const child = createFakeChild();
    const killTree = vi.fn();
    const pending = runManagedProcess(child, {
      timeoutMs: 30,
      killGraceMs: 40,
      killTree,
    });

    const outcome = await pending;
    expect(killTree).toHaveBeenCalledWith(child);
    expect(outcome.timedOut).toBe(true);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.detachedHandlesHeld).toBe(true);
    expect(child.stdout.destroy).toHaveBeenCalled();
    expect(child.stderr.destroy).toHaveBeenCalled();
  });

  it('terminates the process tree and settles promptly when abortSignal fires', async () => {
    const child = createFakeChild();
    const killTree = vi.fn();
    const controller = new AbortController();
    const pending = runManagedProcess(child, {
      timeoutMs: 0,
      abortSignal: controller.signal,
      killGraceMs: 40,
      killTree,
    });

    controller.abort();
    const outcome = await pending;
    expect(killTree).toHaveBeenCalledWith(child);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.timedOut).toBe(false);
  });
});

describe('execute_shell_command real-process lifecycle', { timeout: 15000 }, () => {
  it('returns cancelled immediately without spawning when abortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = JSON.parse(await execTools.execute_shell_command.execute(
      { command: 'echo should_not_run' },
      null,
      { abortSignal: controller.signal },
    ));
    expect(res.success).toBe(false);
    expect(res.cancelled).toBe(true);
  });

  it('cancels a running shell command promptly when abortSignal fires', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const runPromise = execTools.execute_shell_command.execute(
      { command: 'node -e "setTimeout(() => console.log(1), 15000)"', timeoutMs: 0 },
      null,
      { abortSignal: controller.signal },
    );

    setTimeout(() => controller.abort(), 150);
    const res = JSON.parse(await runPromise);
    expect(res.success).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it('does not hang when a command spawns a detached child that inherits stdio handles', async () => {
    // Spawn a short-lived parent node process that launches a detached child
    // inheriting stdout/stderr, prints the child PID, and exits immediately.
    const startedAt = Date.now();
    const cmd = 'node -e "const cp=require(\'child_process\');const c=cp.spawn(process.execPath,[\'-e\',\'setTimeout(()=>{},15000)\'],{detached:true,stdio:\'inherit\'});c.unref();console.log(\'CHILD_PID=\'+c.pid);"';
    const res = JSON.parse(await execTools.execute_shell_command.execute(
      { command: cmd, timeoutMs: 10000 },
      null,
      {},
    ));

    // Always clean up the detached helper process so tests leave no orphan.
    const pidMatch = /CHILD_PID=(\d+)/.exec(res.stdout || '');
    if (pidMatch) {
      try { process.kill(Number(pidMatch[1]), 'SIGKILL'); } catch { /* already gone */ }
    }

    expect(res.success).toBe(true);
    expect(res.timedOut).not.toBe(true);
    expect(pidMatch).not.toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(4000);
  });
});
