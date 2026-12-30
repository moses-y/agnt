import { describe, it, expect, vi } from 'vitest';
import {
  DUAL_BRANCH_MAX_ROUNDS,
  DUAL_READ_ONLY_TOOLS,
  DUAL_BRANCH_RUNTIME,
  selectReadOnlyTools,
  buildBlindBranchHistory,
  buildDualSynthesisPacket,
  runDualModePrepass,
  restoreDualUserMessage,
} from './dualModeTurn.js';
import { resolveRuntimeOptions } from './runtimeOptions.js';

describe('DUAL_BRANCH_RUNTIME', () => {
  it('passes resolveRuntimeOptions validation as a non-persisting, non-broadcasting ui runtime', () => {
    const resolved = resolveRuntimeOptions(DUAL_BRANCH_RUNTIME);
    expect(resolved.profile).toBe('ui');
    expect(Object.values(resolved.persist).every((flag) => flag === false)).toBe(true);
    expect(resolved.broadcast).toBe(false);
    expect(resolved.model.fallback).toBe('none');
    expect(resolved.limits.maxToolRounds).toBe(DUAL_BRANCH_MAX_ROUNDS);
  });
});

describe('selectReadOnlyTools', () => {
  it('returns the full read-only allowlist when user has no tool filter', () => {
    const tools = selectReadOnlyTools(null);
    expect(tools).toContain('read_file');
    expect(tools).toContain('recall');
    expect(tools).not.toContain('write_file');
    expect(tools).not.toContain('execute_shell_command');
    expect(tools).not.toContain('start_chat');
  });

  it('intersects with explicit user enabledTools and never widens access', () => {
    expect(selectReadOnlyTools(new Set(['read_file', 'write_file', 'execute_shell_command']))).toEqual(['read_file']);
    expect(selectReadOnlyTools(new Set())).toEqual([]);
  });
});

describe('buildBlindBranchHistory', () => {
  it('keeps only clean user/assistant turns and strips tool messages', () => {
    const history = buildBlindBranchHistory([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Hello' },
      { role: 'tool', content: '{"raw":1}' },
      { role: 'assistant', content: 'Hi there' },
    ]);
    expect(history).toEqual([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ]);
  });
});

describe('runDualModePrepass & restoreDualUserMessage', () => {
  it('runs primary and cross-family peer blind in parallel, injects synthesis packet, and restores cleanly', async () => {
    const events = [];
    const branchInputs = [];

    const executeSegment = vi.fn(async (input) => {
      branchInputs.push(input);
      const isPeer = input.body.provider === 'claude-code';
      input.transport.start();
      input.transport.send('final_content', {
        content: isPeer ? 'Opus caught a caching edge case.' : 'Neon found empirical DB metric.',
      });
    });

    const turn = {
      dualMode: true,
      userId: 'u1',
      authToken: 'Bearer tok',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      streamAbortController: new AbortController(),
      conversationContext: { enabledTools: null },
      sendEvent: (name, data) => events.push({ name, data }),
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Prior turn' },
        { role: 'assistant', content: 'Prior reply' },
        { role: 'user', content: 'Design the memory architecture.' },
      ],
    };

    const res = await runDualModePrepass(turn, {
      executeSegment,
      resolvePeer: vi.fn(async () => ({
        provider: 'claude-code',
        model: 'claude-fable-5-2',
        family: 'anthropic',
        source: 'fallback',
      })),
    });

    expect(res.active).toBe(true);
    expect(branchInputs).toHaveLength(2);

    // Neither branch sees the other's draft; both enforce recursion lock and non-persisting runtime
    for (const input of branchInputs) {
      expect(input.internalRuntime).toEqual(DUAL_BRANCH_RUNTIME);
      expect(input.body.dualMode).toBe(false);
      expect(input.body._dualBranch).toBe(true);
      expect(input.body.persistDefault).toBe(false);
      expect(input.body.routingMode).toBe('pinned');
      expect(input.body.enabledTools.every((t) => DUAL_READ_ONLY_TOOLS.has(t))).toBe(true);
      expect(input.body.message).toContain('Design the memory architecture.');
      expect(input.body.message).not.toContain('Opus caught');
      expect(input.body.message).not.toContain('Neon found');
    }

    // Live progress events emitted for both branches
    expect(events.filter((e) => e.name === 'tool_start')).toHaveLength(2);
    expect(events.filter((e) => e.name === 'tool_end')).toHaveLength(2);

    // Latest user message now carries the synthesis packet with both blind answers
    const injected = turn.messages[3].content;
    expect(injected).toContain('EVIDENCE BEATS ELOQUENCE');
    expect(injected).toContain('Neon found empirical DB metric.');
    expect(injected).toContain('Opus caught a caching edge case.');
    expect(injected).toContain('<details><summary>Raw output');

    // Finalizer restoration returns the clean original prompt
    expect(restoreDualUserMessage(turn)).toBe(true);
    expect(turn.messages[3].content).toBe('Design the memory architecture.');
  });

  it('degrades gracefully to single-model when no cross-family peer is configured', async () => {
    const events = [];
    const executeSegment = vi.fn();
    const turn = {
      dualMode: true,
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      streamAbortController: new AbortController(),
      sendEvent: (name, data) => events.push({ name, data }),
      messages: [{ role: 'user', content: 'Hello' }],
    };

    const res = await runDualModePrepass(turn, {
      executeSegment,
      resolvePeer: vi.fn(async () => null),
    });

    expect(res).toEqual({ active: false, reason: 'no_peer' });
    expect(executeSegment).not.toHaveBeenCalled();
    expect(turn.messages[0].content).toBe('Hello');
    expect(events.some((e) => e.name === 'tool_end' && e.data?.toolCall?.name === 'dual_mode_check')).toBe(true);
  });

  it('preserves non-text multimodal parts when injecting synthesis packet and restores original array', async () => {
    const executeSegment = vi.fn(async (input) => {
      input.transport.start();
      input.transport.send('final_content', { content: 'Reviewed diagram.' });
    });
    const imagePart = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
    const originalContent = [{ type: 'text', text: 'Critique this diagram.' }, imagePart];
    const turn = {
      dualMode: true,
      userId: 'u1',
      normalizedProvider: 'antigravity',
      model: 'gemini-4-neon',
      streamAbortController: new AbortController(),
      sendEvent: vi.fn(),
      messages: [{ role: 'user', content: originalContent }],
    };

    const res = await runDualModePrepass(turn, {
      executeSegment,
      resolvePeer: vi.fn(async () => ({ provider: 'claude-code', model: 'claude-fable-5-2', family: 'anthropic' })),
    });
    expect(res.active).toBe(true);
    expect(Array.isArray(turn.messages[0].content)).toBe(true);
    expect(turn.messages[0].content[0].text).toContain('Reviewed diagram.');
    expect(turn.messages[0].content[1]).toEqual(imagePart);

    expect(restoreDualUserMessage(turn)).toBe(true);
    expect(turn.messages[0].content).toBe(originalContent);
  });

  it('still builds synthesis packet cleanly when one branch fails', () => {
    const packet = buildDualSynthesisPacket({
      rawPrompt: 'Audit cache',
      primary: { provider: 'antigravity', model: 'gemini-4-neon', label: 'gemini-4-neon', ok: true, content: 'Found cache leak.' },
      peer: { provider: 'claude-code', model: 'claude-fable-5-2', label: 'claude-fable-5-2', ok: false, error: 'timeout' },
    });
    expect(packet).toContain('Found cache leak.');
    expect(packet).toContain('[Branch failed: timeout]');
  });
});
