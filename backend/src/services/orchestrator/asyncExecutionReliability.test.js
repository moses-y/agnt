import { describe, it, expect, vi } from 'vitest';
import asyncToolQueue from '../AsyncToolQueue.js';
import { shouldTriggerAutonomousFollowup, AUTONOMOUS_FOLLOWUP_TOOLS } from './autonomousFollowupConfig.js';

describe('AsyncToolQueue abort signal propagation', () => {
  it('passes AbortSignal to single async tool executions and aborts it on cancel()', async () => {
    let receivedSignal = null;
    let abortedObserved = false;

    const executionId = asyncToolQueue.enqueue(
      'tc-abort-1',
      'conv-abort-1',
      'user-1',
      'execute_shell_command',
      { command: 'long-job', _executeAsync: true },
      'msg-1',
      {},
      async (_args, _onProgress, signal) => {
        receivedSignal = signal;
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            abortedObserved = true;
            resolve(JSON.stringify({ success: false, cancelled: true }));
          }, { once: true });
        });
      },
      { chatType: 'orchestrator' },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal.aborted).toBe(false);

    const cancelRes = asyncToolQueue.cancel(executionId);
    expect(cancelRes.success).toBe(true);
    expect(receivedSignal.aborted).toBe(true);
    expect(abortedObserved).toBe(true);
  });

  it('passes AbortSignal to periodic async tool executions', async () => {
    let receivedSignal = null;

    const executionId = asyncToolQueue.enqueue(
      'tc-periodic-1',
      'conv-periodic-1',
      'user-1',
      'execute_shell_command',
      { command: 'poll', _executeAsync: true, _interval: 60, _stopAfter: 2 },
      'msg-2',
      {},
      async (_args, _onProgress, signal) => {
        receivedSignal = signal;
        return JSON.stringify({ success: true });
      },
      { chatType: 'orchestrator' },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    asyncToolQueue.cancel(executionId);
    expect(receivedSignal.aborted).toBe(true);
  });
});

describe('autonomousFollowupConfig', () => {
  it('wakes the assistant on completion/failure for long-running execution tools', () => {
    for (const tool of [
      'execute_shell_command',
      'file_operations',
      'execute_javascript_code',
      'codex_exec',
      'grok_exec',
      'cursor_exec',
    ]) {
      expect(AUTONOMOUS_FOLLOWUP_TOOLS.has(tool)).toBe(true);
      expect(shouldTriggerAutonomousFollowup(tool)).toBe(true);
    }
  });

  it('keeps fast/UI-card tools opt-in so they do not spawn noisy follow-ups', () => {
    expect(shouldTriggerAutonomousFollowup('web_search')).toBe(false);
    expect(shouldTriggerAutonomousFollowup('generate_image')).toBe(false);
  });
});
