/**
 * End-to-end integration tests for autonomous follow-ups routed through the
 * real orchestrator pipeline (executeChatSegment).
 *
 * Verifies:
 *  1. Prompt-cache prefix preservation (systemFp, toolsFp, messageHashes) across
 *     Interactive Turn 1 -> Async Follow-Up Turn -> Interactive Turn 2 (via the
 *     real frontend buildChatHistory projection) on Anthropic native thinking,
 *     OpenAI Chat Completions, and OpenAI Responses (_responsesOutputItems).
 *  2. Keyword-rich async tool output does not expand toolsFp in warm chats.
 *  3. Active /skill and [PAGE CONTEXT] stay intact across follow-ups without
 *     spurious deactivation blocks.
 *  4. Mid-run user steering drains cleanly inside a running follow-up turn.
 *  5. Explicit Stop (cancelRun + clearPending) aborts a running follow-up turn
 *     and prevents queued triggers from chaining.
 *  6. Superseded runs cannot terminate the replacing run's activeRuns entry or
 *     clobber its conversation state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../ai/LlmService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createLlmClient: vi.fn(async () => ({})),
}));
vi.mock('../ai/kernel/llmAdapters.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createLlmAdapter: vi.fn(),
}));

import { createLlmAdapter } from '../ai/kernel/llmAdapters.js';
import * as orchestrator from '../OrchestratorService.js';
import autonomousMessageService from '../AutonomousMessageService.js';
import conversationManager from '../ConversationManager.js';
import {
  startRun,
  endRun,
  cancelRun,
  hasActiveRun,
  getRunStatus,
  _resetForTests as resetActiveRuns,
} from './activeRuns.js';
import { fingerprintRequest, findHistoryDivergence } from './cacheRoundTracker.js';
import { createTurnHarness, toolCall, PIN, SECOND_TIER } from './turn/turnScenarios.testkit.js';
import { clientNextTurn } from './clientHistoryBuilder.testkit.js';

const TIMEOUT = 60_000;

function makeCapturingAdapter(provider, steps, captureLog, formatToolResults) {
  let stepIdx = 0;
  return {
    deferredToolStyle: () => null,
    async callStream(messages, tools, onChunk, context) {
      const step = steps[stepIdx++];
      if (!step) throw new Error(`Unexpected model call #${stepIdx} on ${provider}`);
      const snap = {
        provider,
        messages: JSON.parse(JSON.stringify(messages)),
        tools: JSON.parse(JSON.stringify(tools)),
        fp: fingerprintRequest({ provider, model: context?.model || '', messages, tools }),
      };
      captureLog.push(snap);
      if (typeof step.onCall === 'function') {
        await step.onCall({ messages, tools, context });
      }
      if (context?.abortSignal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      const content = step.content ?? '';
      if (content && onChunk) onChunk({ type: 'content', delta: content, accumulated: content });
      const responseMessage = step.responseMessage
        ? JSON.parse(JSON.stringify(step.responseMessage))
        : { role: 'assistant', content, ...(step.toolCalls?.length ? { tool_calls: step.toolCalls } : {}) };
      const usage = step.usage || {
        prompt_tokens: 10_000,
        completion_tokens: 120,
        total_tokens: 10_120,
        prompt_tokens_details: { cached_tokens: 9_800 },
      };
      return {
        responseMessage,
        toolCalls: step.toolCalls || [],
        usage,
      };
    },
    formatToolResults: formatToolResults || ((results) => results.map((r) => ({
      role: 'tool',
      tool_call_id: r.tool_call_id,
      content: r.content,
    }))),
  };
}

describe('autonomous follow-up turns — prompt caching, steering, Stop, and supersession', () => {
  let origBatchMs;
  let origRetries;
  let origRetryDelay;
  let origExecuteSegment;

  beforeEach(() => {
    origBatchMs = autonomousMessageService.batchMs;
    origRetries = autonomousMessageService.contextRetryAttempts;
    origRetryDelay = autonomousMessageService.contextRetryDelayMs;
    origExecuteSegment = autonomousMessageService.executeSegment;
    autonomousMessageService.batchMs = 0;
    autonomousMessageService.contextRetryAttempts = 1;
    autonomousMessageService.contextRetryDelayMs = 0;
    resetActiveRuns();
    createLlmAdapter.mockReset();
  });

  afterEach(() => {
    autonomousMessageService.batchMs = origBatchMs;
    autonomousMessageService.contextRetryAttempts = origRetries;
    autonomousMessageService.contextRetryDelayMs = origRetryDelay;
    autonomousMessageService.executeSegment = origExecuteSegment;
    resetActiveRuns();
  });

  function wireHermeticFollowupTools(toolFn) {
    autonomousMessageService.executeSegment = (input, ctx) => origExecuteSegment(
      { ...input, dispatchTool: toolFn },
      ctx,
    );
  }

  it('preserves byte-identical systemFp, toolsFp, and message prefix across Turn 1 -> Async Follow-Up -> Turn 2 (OpenAI Chat Completions)', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-cache-openai' });
    const adapter = makeCapturingAdapter('openai', [
      // Turn 1 round 0: invokes a tool
      { toolCalls: [toolCall('call_t1', 'web_search', { query: 'agnt' })] },
      // Turn 1 round 1: final reply while background job runs
      { content: 'Background render started.' },
      // Follow-up round 0: invokes a tool after async completion
      { toolCalls: [toolCall('call_f1', 'web_search', { query: 'verify' })] },
      // Follow-up round 1: final follow-up reply
      { content: 'Render verified and ready.' },
      // Turn 2 round 0: user follows up interactively
      { content: 'Shipping it now.' },
    ], calls);

    createLlmAdapter.mockImplementation(async () => adapter);
    wireHermeticFollowupTools(async ({ name }) => JSON.stringify({ success: true, tool: name }));

    // Interactive Turn 1
    const t1 = await h.turn({ body: { message: 'start the render job', ...PIN } });
    const convId = t1.result.conversationId;
    expect(calls).toHaveLength(2);

    // Async tool finishes with output full of tool-group keywords (email, browser, workflow, database)
    // that would bust toolsFp if keyword expansion ran on system follow-ups.
    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_async_1',
      functionName: 'execute_shell_command',
      executionId: 'exec-async-1',
      duration: 12_000,
      result: { success: true, stdout: 'render ok; email browser workflow database figma plugin' },
      userId: h.userId,
    });
    await h.settle();

    expect(calls).toHaveLength(4);
    const t1Last = calls[1].fp;
    const followupFirst = calls[2].fp;
    const followupLast = calls[3].fp;

    // Transition A: Turn 1 -> Follow-up Turn
    expect(followupFirst.provider).toBe(t1Last.provider);
    expect(followupFirst.model).toBe(t1Last.model);
    expect(followupFirst.systemFp).toBe(t1Last.systemFp);
    expect(followupFirst.toolsFp).toBe(t1Last.toolsFp);
    expect(findHistoryDivergence(t1Last.messageHashes, followupFirst.messageHashes)).toBe(-1);

    // Stored context must contain the trigger message cleanly (no back-to-back assistant turns)
    const afterFollowup = conversationManager.get(convId);
    const nonSysRoles = afterFollowup.messages.filter((m) => m.role !== 'system').map((m) => m.role);
    expect(nonSysRoles).toContain('user');
    for (let i = 1; i < nonSysRoles.length; i += 1) {
      expect(!(nonSysRoles[i - 1] === 'assistant' && nonSysRoles[i] === 'assistant')).toBe(true);
    }

    // Interactive Turn 2 rebuilt through the REAL frontend buildChatHistory
    const turn2Messages = clientNextTurn(afterFollowup.messages, 'openai', 'ship it');
    await h.turn({
      body: {
        messages: turn2Messages,
        conversationId: convId,
        ...PIN,
      },
    });

    expect(calls).toHaveLength(5);
    const turn2First = calls[4].fp;

    // Transition B: Follow-up Turn -> Interactive Turn 2
    expect(turn2First.systemFp).toBe(followupLast.systemFp);
    expect(turn2First.toolsFp).toBe(followupLast.toolsFp);
    expect(findHistoryDivergence(followupLast.messageHashes, turn2First.messageHashes)).toBe(-1);

    const trace = await h.finish();
    // Both Turn 1, Follow-up, and Turn 2 wrote real AgentExecution rows
    expect(trace.footprint.agent_executions.length).toBeGreaterThanOrEqual(3);
  }, TIMEOUT);

  it('preserves Anthropic thinking blocks and OpenAI Responses _responsesOutputItems across follow-up turns', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-cache-responses' });
    const args = JSON.stringify({ query: 'agnt' });
    const respOutputItems = [
      { type: 'reasoning', id: 'rs_turn1', encrypted_content: 'ENC_BLOCK_1', summary: [] },
      { type: 'function_call', call_id: 'call_r1', name: 'web_search', arguments: args },
    ];
    const adapter = makeCapturingAdapter('openai', [
      {
        responseMessage: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_r1', type: 'function', function: { name: 'web_search', arguments: args } }],
          _responsesOutputItems: respOutputItems,
        },
        toolCalls: [{ id: 'call_r1', type: 'function', function: { name: 'web_search', arguments: args } }],
      },
      {
        responseMessage: {
          role: 'assistant',
          content: 'Queued render.',
          _responsesOutputItems: [{ type: 'reasoning', id: 'rs_final1', encrypted_content: 'ENC_FINAL_1', summary: [] }],
        },
      },
      { content: 'Follow-up noticed everything intact.' },
    ], calls);

    createLlmAdapter.mockImplementation(async () => adapter);

    const t1 = await h.turn({ body: { message: 'start with reasoning', ...PIN } });
    const convId = t1.result.conversationId;

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_async_r',
      functionName: 'execute_shell_command',
      executionId: 'exec-r',
      duration: 4000,
      result: { success: true },
      userId: h.userId,
    });
    await h.settle();

    expect(calls).toHaveLength(3);
    // Both the tool-round assistant message AND the non-tool final assistant
    // message kept their _responsesOutputItems on the follow-up request!
    const followupMsgs = calls[2].messages;
    const withItems = followupMsgs.filter((m) => Array.isArray(m._responsesOutputItems));
    expect(withItems).toHaveLength(2);
    expect(withItems[0]._responsesOutputItems[0].encrypted_content).toBe('ENC_BLOCK_1');
    expect(withItems[1]._responsesOutputItems[0].encrypted_content).toBe('ENC_FINAL_1');
    expect(findHistoryDivergence(calls[1].fp.messageHashes, calls[2].fp.messageHashes)).toBe(-1);

    await h.finish();
  }, TIMEOUT);

  it('preserves Anthropic native thinking blocks, signatures, and full tool results across Turn 1 -> Follow-Up -> Turn 2', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-cache-anthropic' });
    const LONG_OUTPUT = JSON.stringify({ success: true, output: 'line of render output\n'.repeat(250) });
    h.tool('web_search', async () => LONG_OUTPUT);
    wireHermeticFollowupTools(async () => LONG_OUTPUT);

    const anthropicFormatResults = (results) => [{
      role: 'user',
      content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.tool_call_id, content: r.content })),
    }];

    const adapter = makeCapturingAdapter('anthropic', [
      // Turn 1 round 0: native thinking + tool_use
      {
        responseMessage: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'SIG-T1' },
            { type: 'text', text: 'Checking first.' },
            { type: 'tool_use', id: 'toolu_t1', name: 'web_search', input: { query: 'agnt' } },
          ],
        },
        toolCalls: [toolCall('toolu_t1', 'web_search', { query: 'agnt' })],
        usage: { input_tokens: 500, cache_creation_input_tokens: 8000, cache_read_input_tokens: 0, output_tokens: 80 },
      },
      // Turn 1 round 1: final reply
      {
        responseMessage: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '', signature: 'SIG-T1-END' }, { type: 'text', text: 'Async render running.' }],
        },
        usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 8500, output_tokens: 40 },
      },
      // Follow-up round 0: native thinking + tool_use
      {
        responseMessage: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'SIG-F1' },
            { type: 'tool_use', id: 'toolu_f1', name: 'web_search', input: { query: 'verify' } },
          ],
        },
        toolCalls: [toolCall('toolu_f1', 'web_search', { query: 'verify' })],
        usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 8620, output_tokens: 60 },
      },
      // Follow-up round 1: final reply
      {
        responseMessage: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Verified frames.' }],
        },
        usage: { input_tokens: 150, cache_creation_input_tokens: 0, cache_read_input_tokens: 8820, output_tokens: 40 },
      },
      // Turn 2: user follows up interactively via real frontend buildChatHistory
      {
        responseMessage: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] },
        usage: { input_tokens: 90, cache_creation_input_tokens: 0, cache_read_input_tokens: 8970, output_tokens: 20 },
      },
    ], calls, anthropicFormatResults);

    createLlmAdapter.mockImplementation(async () => adapter);

    const t1 = await h.turn({ body: { message: 'start anthropic render', ...SECOND_TIER } });
    const convId = t1.result.conversationId;

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'toolu_async_1',
      functionName: 'execute_shell_command',
      executionId: 'exec-anth-1',
      duration: 9000,
      result: { success: true, frames: 15 },
      userId: h.userId,
    });
    await h.settle();

    expect(calls).toHaveLength(4);
    // Transition A: Turn 1 -> Follow-up preserves exact systemFp, toolsFp, thinking signatures, and prefix
    expect(calls[2].fp.systemFp).toBe(calls[1].fp.systemFp);
    expect(calls[2].fp.toolsFp).toBe(calls[1].fp.toolsFp);
    expect(findHistoryDivergence(calls[1].fp.messageHashes, calls[2].fp.messageHashes)).toBe(-1);

    // Transition B: Follow-up -> Interactive Turn 2 (rebuilt by real frontend buildChatHistory + rehydrated!)
    const afterFollowup = conversationManager.get(convId);
    const turn2Messages = clientNextTurn(afterFollowup.messages, 'anthropic', 'ship the render');
    await h.turn({
      body: {
        messages: turn2Messages,
        conversationId: convId,
        ...SECOND_TIER,
      },
    });

    expect(calls).toHaveLength(5);
    expect(calls[4].fp.systemFp).toBe(calls[3].fp.systemFp);
    expect(calls[4].fp.toolsFp).toBe(calls[3].fp.toolsFp);
    expect(findHistoryDivergence(calls[3].fp.messageHashes, calls[4].fp.messageHashes)).toBe(-1);
    // Thinking signatures from BOTH Turn 1 and Follow-up survived into Turn 2!
    const turn2Json = JSON.stringify(calls[4].messages);
    expect(turn2Json).toContain('SIG-T1');
    expect(turn2Json).toContain('SIG-F1');

    await h.finish();
  }, TIMEOUT);

  it('keeps active /skill and [PAGE CONTEXT] intact across follow-up without spurious None blocks', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-skill-page' });
    const adapter = makeCapturingAdapter('openai', [
      { content: 'Started async workflow build.' },
      { content: 'Build finished cleanly.' },
    ], calls);
    createLlmAdapter.mockImplementation(async () => adapter);

    const t1 = await h.turn({
      body: {
        message: 'build workflow',
        workflowId: 'wf-42',
        workflowContext: { name: 'Deployer', description: 'Ships builds' },
        skillName: 'DeployChecklist',
        skillInstructions: 'Always verify checksums before deploying.',
        ...PIN,
      },
      chatType: 'workflow',
    });
    const convId = t1.result.conversationId;

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_wf_1',
      functionName: 'execute_shell_command',
      executionId: 'exec-wf-1',
      duration: 3000,
      result: { success: true, checksum: 'abc123' },
      userId: h.userId,
    });
    await h.settle();

    expect(calls).toHaveLength(2);
    const followupTrigger = calls[1].messages.at(-1).content;
    expect(followupTrigger).not.toContain('no longer active');
    expect(followupTrigger).not.toContain('has left the page');
    expect(calls[1].fp.systemFp).toBe(calls[0].fp.systemFp);
    expect(calls[1].fp.toolsFp).toBe(calls[0].fp.toolsFp);
    expect(findHistoryDivergence(calls[0].fp.messageHashes, calls[1].fp.messageHashes)).toBe(-1);

    await h.finish();
  }, TIMEOUT);

  it('supports mid-run steering inside a running follow-up turn', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-steer' });
    let convId = null;

    const adapter = makeCapturingAdapter('openai', [
      { content: 'Started job.' },
      { toolCalls: [toolCall('call_s1', 'web_search', { query: 'step1' })] },
      { content: 'Redirected to option B as requested.' },
    ], calls);
    createLlmAdapter.mockImplementation(async () => adapter);
    wireHermeticFollowupTools(async () => {
      // Mid-run user steer arrives while follow-up is executing its tool round
      expect(hasActiveRun(convId)).toBe(true);
      orchestrator.stashSteer(convId, 'Switch to option B instead');
      return JSON.stringify({ success: true, results: ['step1'] });
    });

    const t1 = await h.turn({ body: { message: 'start job', ...PIN } });
    convId = t1.result.conversationId;

    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_async_s',
      functionName: 'execute_shell_command',
      executionId: 'exec-s',
      duration: 2000,
      result: { success: true },
      userId: h.userId,
    });
    await h.settle();

    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[2].messages)).toContain('Switch to option B instead');
    expect(hasActiveRun(convId)).toBe(false);

    await h.finish();
  }, TIMEOUT);

  it('Stop (cancelRun + clearPending) aborts an in-flight follow-up turn and drops queued triggers', async () => {
    const calls = [];
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'auto-stop' });
    let convId = null;
    let releaseFirstCall;
    const enteredFollowup = new Promise((resolve) => {
      releaseFirstCall = resolve;
    });
    let allowContinue;
    const waitGate = new Promise((resolve) => {
      allowContinue = resolve;
    });

    const adapter = makeCapturingAdapter('openai', [
      { content: 'Started background work.' },
      {
        onCall: async () => {
          releaseFirstCall();
          await waitGate;
        },
        toolCalls: [toolCall('call_never', 'web_search', { query: 'should-not-run' })],
      },
      { content: 'Should never reach round 2.' },
    ], calls);
    createLlmAdapter.mockImplementation(async () => adapter);

    const t1 = await h.turn({ body: { message: 'run background task', ...PIN } });
    convId = t1.result.conversationId;

    const followupPromise = autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_stop_1',
      functionName: 'execute_shell_command',
      executionId: 'exec-stop-1',
      duration: 1000,
      result: { success: true },
      userId: h.userId,
    });

    await enteredFollowup;
    // Follow-up MUST be registered in activeRuns!
    expect(hasActiveRun(convId)).toBe(true);
    expect(getRunStatus(convId, h.userId).active).toBe(true);

    // Queue another async completion behind it, then click Stop
    await autonomousMessageService.triggerToolCompletion(convId, {
      toolCallId: 'call_stop_2',
      functionName: 'execute_shell_command',
      executionId: 'exec-stop-2',
      duration: 1000,
      result: { success: true },
      userId: h.userId,
    });
    expect(autonomousMessageService.getStats().queued).toBe(1);

    const cancelResult = cancelRun(convId, h.userId);
    const cleared = autonomousMessageService.clearPending(convId);
    expect(cancelResult).toBe('cancelled');
    expect(cleared).toBe(1);

    allowContinue();
    await followupPromise;
    await h.settle();

    // Only Turn 1 + the aborted Round 0 of follow-up ran; never Round 2 or queued trigger #2
    expect(calls).toHaveLength(2);
    expect(autonomousMessageService.getStats().queued).toBe(0);
    expect(hasActiveRun(convId)).toBe(false);

    await h.finish();
  }, TIMEOUT);

  it('superseded run unwinding cannot terminate the replacing run or overwrite its activeRuns slot', async () => {
    const convId = 'conv-supersede-guard';
    const abortA = new AbortController();
    const abortB = new AbortController();

    const runA = startRun({ conversationId: convId, userId: 'u1', chatType: 'orchestrator', abortController: abortA });
    const runB = startRun({ conversationId: convId, userId: 'u1', chatType: 'orchestrator', abortController: abortB });

    expect(abortA.signal.aborted).toBe(true);
    expect(runA.ended).toBe(true);
    expect(runA.endStatus).toBe('superseded');
    expect(runB.ended).toBe(false);

    // Simulating Run A's turnFinalizer unwinding AFTER Run B replaced it
    endRun(convId, 'cancelled', runA);

    expect(runB.ended).toBe(false);
    expect(hasActiveRun(convId)).toBe(true);

    // Run B finishing cleanly releases its own slot
    endRun(convId, 'completed', runB);
    expect(runB.ended).toBe(true);
    expect(hasActiveRun(convId)).toBe(false);
  });
});
