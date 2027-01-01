import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getByConversationId: vi.fn(async () => null),
  loadConversationState: vi.fn(async () => null),
  getSessionToken: vi.fn(() => null),
}));

vi.mock('../models/ConversationLogModel.js', () => ({
  default: { getByConversationId: mocks.getByConversationId },
}));
vi.mock('./orchestrator/conversationStateStore.js', () => ({
  loadConversationState: mocks.loadConversationState,
}));
vi.mock('./auth/sessionTokenCache.js', () => ({
  getSessionToken: mocks.getSessionToken,
}));

import autonomousMessageService, {
  DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS,
  MAX_AUTONOMOUS_TOOL_ROUNDS_CEILING,
  MAX_TRIGGER_MESSAGE_CHARS,
  resolveAutonomousToolRounds,
  buildAutonomousAdapterOptions,
  buildBatchedTriggerMessage,
} from './AutonomousMessageService.js';
import conversationManager from './ConversationManager.js';
import { startRun, endRun, _resetForTests as resetActiveRuns } from './orchestrator/activeRuns.js';

describe('AutonomousMessageService', () => {
  const convId = 'conv-auto-test';
  let originalExecuteSegment;
  let segmentCalls;

  beforeEach(() => {
    vi.clearAllMocks();
    resetActiveRuns();
    conversationManager.delete(convId);
    autonomousMessageService.clearPending(convId);
    autonomousMessageService.processing.clear();
    autonomousMessageService.batchMs = 0;
    autonomousMessageService.contextRetryAttempts = 1;
    autonomousMessageService.contextRetryDelayMs = 0;
    originalExecuteSegment = autonomousMessageService.executeSegment;
    segmentCalls = [];
    autonomousMessageService.executeSegment = vi.fn(async (input, ctx) => {
      segmentCalls.push({ input, ctx });
      return { status: 'response_ended', finalContent: 'Follow-up complete.' };
    });
  });

  afterEach(() => {
    autonomousMessageService.executeSegment = originalExecuteSegment;
    autonomousMessageService.batchMs = 350;
    autonomousMessageService.contextRetryAttempts = 6;
    autonomousMessageService.contextRetryDelayMs = 1000;
    resetActiveRuns();
    conversationManager.delete(convId);
    autonomousMessageService.clearPending(convId);
    autonomousMessageService.processing.clear();
  });

  it('resolves autonomous tool round limits cleanly', () => {
    expect(resolveAutonomousToolRounds({})).toBe(DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS);
    expect(resolveAutonomousToolRounds({ maxToolRounds: 12 })).toBe(12);
    expect(resolveAutonomousToolRounds({ maxToolRounds: 100 })).toBe(MAX_AUTONOMOUS_TOOL_ROUNDS_CEILING);
    expect(resolveAutonomousToolRounds({ maxToolRounds: 0 })).toBe(DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS);
  });

  it('forwards conversationId and reasoning options to preserve warm sessions', () => {
    expect(buildAutonomousAdapterOptions({ reasoningEnabled: true, reasoningValue: 'high' }, convId)).toEqual({
      conversationId: convId,
      reasoningEnabled: true,
      reasoningValue: 'high',
    });
  });

  it('defers while a turn is active and flushes with fresh context after turn end', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'stale' }],
      reasoningEnabled: true,
      reasoningValue: 'high',
      chatType: 'orchestrator',
      authToken: 'Bearer old-token',
    });
    startRun({ conversationId: convId, userId: 'u1', chatType: 'orchestrator', abortController: new AbortController() });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] done',
    });
    expect(segmentCalls).toHaveLength(0);
    expect(autonomousMessageService.getStats().queued).toBe(1);

    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'claude-code',
      model: 'claude-opus-5-6',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'fresh history' },
        { role: 'assistant', content: 'queued job' },
      ],
      reasoningEnabled: true,
      reasoningValue: 'high',
      chatType: 'orchestrator',
      authToken: 'Bearer fresh-token',
      agentExecutionId: 'exec-parent-1',
    });
    endRun(convId, 'completed');
    autonomousMessageService.onConversationTurnEnded(convId);

    await vi.waitFor(() => expect(segmentCalls).toHaveLength(1));
    const { input, ctx } = segmentCalls[0];
    expect(input.userId).toBe('u1');
    expect(input.authToken).toBe('Bearer fresh-token');
    expect(input.originClientId).toBeNull();
    expect(input.chatType).toBe('orchestrator');
    expect(input.internalRuntime).toEqual({
      profile: 'ui',
      limits: { maxToolRounds: DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS },
    });
    expect(input.body).toMatchObject({
      conversationId: convId,
      provider: 'claude-code',
      model: 'claude-opus-5-6',
      routingMode: 'pinned',
      persistDefault: false,
      reasoningEnabled: true,
      reasoningValue: 'high',
      _isSystemFollowup: true,
    });
    // System message is stripped from input history so turnContext prepends the frozen prompt
    expect(input.body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(input.body.messages[2].content).toBe('[System: Async tool completed] done');
    expect(ctx).toEqual({ parentExecutionId: 'exec-parent-1' });
  });

  it('coalesces multiple async completions queued during an active turn into ONE follow-up turn', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'anthropic',
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'run both jobs' }, { role: 'assistant', content: 'started both' }],
      chatType: 'orchestrator',
    });
    startRun({ conversationId: convId, userId: 'u1', chatType: 'orchestrator', abortController: new AbortController() });

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'tc-1',
      functionName: 'execute_shell_command',
      executionId: 'exec-1',
      duration: 5000,
      result: { success: true, stdout: 'job 1 ok' },
    });
    await autonomousMessageService.triggerToolFailure(convId, {
      toolCallId: 'tc-2',
      functionName: 'execute_shell_command',
      executionId: 'exec-2',
      error: 'exit code 1',
    });

    expect(autonomousMessageService.getStats().queued).toBe(2);
    expect(segmentCalls).toHaveLength(0);

    endRun(convId, 'completed');
    autonomousMessageService.onConversationTurnEnded(convId);

    await vi.waitFor(() => expect(segmentCalls).toHaveLength(1));
    const trigger = segmentCalls[0].input.body.messages.at(-1);
    expect(trigger.role).toBe('user');
    expect(trigger.content).toMatch(/^\[System: 2 async tools finished\]/);
    expect(trigger.content).toContain('job 1 ok');
    expect(trigger.content).toContain('exit code 1');
    expect(trigger.content.length).toBeLessThanOrEqual(MAX_TRIGGER_MESSAGE_CHARS);
    expect(autonomousMessageService.getStats().queued).toBe(0);
  });

  it('preserves surface page context, active skill, enabledTools, and fresh session token while omitting voice/text registers', async () => {
    mocks.getSessionToken.mockReturnValue('live-session-jwt');
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'anthropic',
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'edit workflow' }],
      chatType: 'workflow',
      workflowId: 'wf-9',
      workflowContext: { name: 'Build Pipeline' },
      voiceMode: true,
      textMode: true,
      enabledTools: new Set(['execute_shell_command', 'read_file']),
      _turnSkill: { skillId: 'sk-1', skillName: 'Checklist', skillInstructions: 'Always verify outputs.' },
      maxToolRounds: 15,
      authToken: 'Bearer stale-token',
    });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] build done',
    });

    expect(segmentCalls).toHaveLength(1);
    const { input } = segmentCalls[0];
    expect(input.authToken).toBe('Bearer live-session-jwt');
    expect(input.chatType).toBe('workflow');
    expect(input.internalRuntime.limits.maxToolRounds).toBe(15);
    expect(input.body.workflowId).toBe('wf-9');
    expect(input.body.workflowContext).toEqual({ name: 'Build Pipeline' });
    expect(input.body.skillId).toBe('sk-1');
    expect(input.body.skillInstructions).toBe('Always verify outputs.');
    expect(input.body.enabledTools).toEqual(['execute_shell_command', 'read_file']);
    expect(input.body.voiceMode).toBeUndefined();
    expect(input.body.textMode).toBeUndefined();
  });

  it('caps huge async tool payloads strictly under activeRuns replay truncation limit', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'openai',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'dump huge log' }],
    });

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'tc-big',
      functionName: 'execute_shell_command',
      executionId: 'exec-big',
      duration: 2000,
      result: { success: true, stdout: 'X'.repeat(60_000) },
    });

    expect(segmentCalls).toHaveLength(1);
    const trigger = segmentCalls[0].input.body.messages.at(-1);
    expect(trigger.content.length).toBeLessThanOrEqual(MAX_TRIGGER_MESSAGE_CHARS);
    expect(trigger.content).toContain('[...truncated');

    const batched = buildBatchedTriggerMessage([
      { role: 'user', content: `[System: Async tool completed]\n${'A'.repeat(15_000)}` },
      { role: 'user', content: `[System: Async tool completed]\n${'B'.repeat(15_000)}` },
      { role: 'user', content: `[System: Async tool completed]\n${'C'.repeat(15_000)}` },
    ]);
    expect(batched.content.length).toBeLessThanOrEqual(MAX_TRIGGER_MESSAGE_CHARS);
  });

  it('clearPending drops queued and batching triggers and a cancelled follow-up does not chain', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'openai',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'go' }],
    });

    // 1. Queued inside batch window, then cleared by Stop
    autonomousMessageService.batchMs = 500;
    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] first',
    });
    expect(autonomousMessageService.getStats().queued).toBe(1);
    expect(autonomousMessageService.clearPending(convId)).toBe(1);
    expect(autonomousMessageService.getStats().queued).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(segmentCalls).toHaveLength(0);

    // 2. Follow-up runs and gets cancelled while another trigger arrived behind it: must NOT auto-chain
    autonomousMessageService.batchMs = 0;
    autonomousMessageService.executeSegment = vi.fn(async (input) => {
      segmentCalls.push({ input });
      // Another async callback arrives mid-flight
      await autonomousMessageService.triggerAutonomousMessage(convId, {
        role: 'user',
        content: '[System: Async tool completed] queued behind cancelled run',
      });
      return { status: 'cancelled', finalContent: '' };
    });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] will be stopped',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(segmentCalls).toHaveLength(1);
  });

  it('recovers cold conversation context from persisted log + state when absent from memory', async () => {
    mocks.getSessionToken.mockReturnValue('cold-session-jwt');
    mocks.getByConversationId.mockResolvedValue({
      messages: [
        { role: 'system', content: 'old sys' },
        { role: 'user', content: 'start long goal' },
        { role: 'assistant', content: 'goal running' },
      ],
    });
    mocks.loadConversationState.mockResolvedValue({ _frozenWorkspaceSection: 'ws' });

    await autonomousMessageService.triggerAutonomousMessage(
      convId,
      { role: 'user', content: '[System: Goal completed — synthesize results for user]\ndone' },
      { userId: 'u-cold' },
    );

    expect(mocks.getByConversationId).toHaveBeenCalledWith(convId, 'u-cold');
    expect(segmentCalls).toHaveLength(1);
    const { input } = segmentCalls[0];
    expect(input.userId).toBe('u-cold');
    expect(input.authToken).toBe('Bearer cold-session-jwt');
    expect(input.body.routingMode).toBe('default');
    expect(input.body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });
});
