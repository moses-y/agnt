import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  createLlmClient: vi.fn(async () => ({ mockClient: true })),
  createLlmAdapter: vi.fn(),
  executeTool: vi.fn(async (name, args) => JSON.stringify({ ok: true, tool: name, args })),
  broadcastToUser: vi.fn(),
  updateConversationLog: vi.fn(async () => ({})),
  getUserSettings: vi.fn(async () => ({ fallbackEnabled: false })),
  findAgent: vi.fn(async () => null),
}));

vi.mock('./ai/LlmService.js', () => ({ createLlmClient: mocks.createLlmClient }));
vi.mock('./orchestrator/llmAdapters.js', () => ({ createLlmAdapter: mocks.createLlmAdapter }));
vi.mock('./orchestrator/tools.js', () => ({ executeTool: mocks.executeTool }));
vi.mock('../utils/realtimeSync.js', () => ({
  broadcastToUser: mocks.broadcastToUser,
  RealtimeEvents: {
    AUTONOMOUS_MESSAGE_START: 'chat:autonomous_message_start',
    AUTONOMOUS_CONTENT_DELTA: 'chat:autonomous_content_delta',
    AUTONOMOUS_MESSAGE_END: 'chat:autonomous_message_end',
    CHAT_TOOL_START: 'chat:tool_start',
    CHAT_TOOL_END: 'chat:tool_end',
  },
}));
vi.mock('../models/ConversationLogModel.js', () => ({ default: { update: mocks.updateConversationLog } }));
vi.mock('../models/UserModel.js', () => ({ default: { getUserSettings: mocks.getUserSettings } }));
vi.mock('../models/AgentModel.js', () => ({ default: { findOne: mocks.findAgent } }));
vi.mock('./ai/CustomOpenAIProviderService.js', () => ({ default: { getProvidersByUserId: vi.fn(async () => []) } }));

import autonomousMessageService, {
  DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS,
  MAX_AUTONOMOUS_TOOL_ROUNDS_CEILING,
  resolveAutonomousToolRounds,
  buildAutonomousAdapterOptions,
} from './AutonomousMessageService.js';
import conversationManager from './ConversationManager.js';
import { startRun, endRun, _resetForTests as resetActiveRuns } from './orchestrator/activeRuns.js';

const SAMPLE_TOOLS = [
  { type: 'function', function: { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'send_email', description: 'Send email', parameters: { type: 'object', properties: {} } } },
];

describe('AutonomousMessageService', () => {
  const convId = 'conv-auto-test';

  beforeEach(() => {
    vi.clearAllMocks();
    resetActiveRuns();
    conversationManager.delete(convId);
    autonomousMessageService.messageQueue.clear();
    autonomousMessageService.processing.clear();
    autonomousMessageService.throttleMs = 0;
  });

  afterEach(() => {
    resetActiveRuns();
    conversationManager.delete(convId);
    autonomousMessageService.messageQueue.clear();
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
    // Store stale Antigravity context from a prior turn
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'stale' }],
      finalToolSchemas: SAMPLE_TOOLS,
      reasoningEnabled: true,
      reasoningValue: 'high',
    });
    startRun({ conversationId: convId, userId: 'u1', chatType: 'orchestrator', abortController: new AbortController() });

    const seenProviders = [];
    const adapterOpts = [];
    mocks.createLlmAdapter.mockImplementation(async (provider, _client, model, opts) => {
      seenProviders.push(`${provider}/${model}`);
      adapterOpts.push(opts);
      return {
        callStream: vi.fn(async () => ({
          responseMessage: { role: 'assistant', content: 'All done on fresh provider.' },
          toolCalls: [],
        })),
        formatToolResults: (results) => results,
      };
    });

    // Async tool finishes while the interactive turn is still active
    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] done',
    });
    expect(mocks.createLlmAdapter).not.toHaveBeenCalled();
    expect(autonomousMessageService.getStats().queued).toBe(1);

    // Interactive turn finishes: stores fresh Claude context, ends run, notifies service
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'claude-code',
      model: 'claude-opus-5-6',
      messages: [{ role: 'user', content: 'fresh history' }],
      finalToolSchemas: SAMPLE_TOOLS,
      reasoningEnabled: true,
      reasoningValue: 'high',
    });
    endRun(convId, 'completed');
    autonomousMessageService.onConversationTurnEnded(convId);

    // Wait for microtask flush
    await vi.waitFor(() => expect(seenProviders).toEqual(['claude-code/claude-opus-5-6']));
    expect(adapterOpts[0]).toEqual({
      conversationId: convId,
      reasoningEnabled: true,
      reasoningValue: 'high',
    });
  });

  it('completes more than 3 tool rounds without premature cutoff', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'start' }],
      finalToolSchemas: SAMPLE_TOOLS,
    });

    let callCount = 0;
    const callStream = vi.fn(async () => {
      callCount++;
      if (callCount <= 5) {
        return {
          responseMessage: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `tc_${callCount}`, function: { name: 'read_file', arguments: '{}' } }],
          },
          toolCalls: [{ id: `tc_${callCount}`, function: { name: 'read_file', arguments: '{}' } }],
        };
      }
      return { responseMessage: { role: 'assistant', content: 'Completed all 5 rounds.' }, toolCalls: [] };
    });

    mocks.createLlmAdapter.mockResolvedValue({
      callStream,
      formatToolResults: (results) => results,
    });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] render done',
    });

    expect(callCount).toBe(6);
    expect(mocks.executeTool).toHaveBeenCalledTimes(5);
    for (const [, passedTools] of callStream.mock.calls) {
      expect(passedTools).toBe(SAMPLE_TOOLS);
    }
  });

  it('keeps tools intact and appends a round-cap notice on wrap-up to preserve prompt cache', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'start' }],
      finalToolSchemas: SAMPLE_TOOLS,
      maxToolRounds: 2,
    });

    const recordedCalls = [];
    let callCount = 0;
    const callStream = vi.fn(async (messages, tools) => {
      callCount++;
      recordedCalls.push({ messages: [...messages], tools });
      if (callCount <= 2) {
        return {
          responseMessage: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `tc_${callCount}`, function: { name: 'read_file', arguments: '{}' } }],
          },
          toolCalls: [{ id: `tc_${callCount}`, function: { name: 'read_file', arguments: '{}' } }],
        };
      }
      return { responseMessage: { role: 'assistant', content: 'Summarized progress cleanly.' }, toolCalls: [] };
    });

    mocks.createLlmAdapter.mockResolvedValue({
      callStream,
      formatToolResults: (results) => results,
    });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] done',
    });

    expect(recordedCalls).toHaveLength(3);
    // Wrap-up call keeps exact same tools array (no cache bust, no "no tools" hallucination)
    expect(recordedCalls[2].tools).toBe(SAMPLE_TOOLS);
    const lastMsg = recordedCalls[2].messages[recordedCalls[2].messages.length - 1];
    expect(lastMsg.role).toBe('user');
    expect(lastMsg.content).toContain('2-round tool limit');
    expect(lastMsg.content).toContain('Do not call any more tools');
  });

  it('falls back to empty tools only if the model disobeys the round-cap notice', async () => {
    conversationManager.store(convId, {
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'start' }],
      finalToolSchemas: SAMPLE_TOOLS,
      maxToolRounds: 1,
    });

    const passedToolLengths = [];
    const callStream = vi.fn(async (_messages, tools) => {
      passedToolLengths.push(tools.length);
      if (tools.length > 0) {
        return {
          responseMessage: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: `tc_${passedToolLengths.length}`, function: { name: 'read_file', arguments: '{}' } }],
          },
          toolCalls: [{ id: `tc_${passedToolLengths.length}`, function: { name: 'read_file', arguments: '{}' } }],
        };
      }
      return { responseMessage: { role: 'assistant', content: 'Forced summary.' }, toolCalls: [] };
    });

    mocks.createLlmAdapter.mockResolvedValue({
      callStream,
      formatToolResults: (results) => results,
    });

    await autonomousMessageService.triggerAutonomousMessage(convId, {
      role: 'user',
      content: '[System: Async tool completed] done',
    });

    // Round 1 (with tools), wrap-up (with tools), fallback (empty tools after disobedience)
    expect(passedToolLengths).toEqual([2, 2, 0]);
  });
});
