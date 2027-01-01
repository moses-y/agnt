import { describe, it, expect, vi } from 'vitest';
import { exciseFlaggedHistory } from '../ai/cliRuntime/historySync.js';
import { reviewDiffScope } from './semanticWorkReview.js';
import { resetDegradedSessionMemory } from '../ai/kernel/transports/claudeBinary.js';

describe('runtimeIntegrity', () => {
  it('excises flagged refusal turns and thinking blocks while preserving prior tool exchanges', () => {
    const conversation = [
      { role: 'user', content: 'Create metrics.js with parseMetricsCsv(raw).' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal draft' },
          { type: 'tool_use', id: 'tu_1', name: 'write_file', input: { path: 'metrics.js' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"success":true}' }],
      },
      { role: 'assistant', content: 'Created metrics.js exporting parseMetricsCsv.' },
      { role: 'user', content: 'Flagged turn prompt' },
      {
        role: 'assistant',
        stopReason: 'refusal',
        content: [{ type: 'text', text: 'The model declined to respond to that turn (frontier_llm).' }],
      },
      { role: 'user', content: 'Now write p95Latency(rows) using parseMetricsCsv.' },
    ];

    const cleaned = exciseFlaggedHistory(conversation);
    expect(cleaned.length).toBe(5);
    expect(cleaned.some((m) => String(m.content).includes('Flagged turn prompt'))).toBe(false);
    expect(cleaned.some((m) => m.stopReason === 'refusal')).toBe(false);
    // Thinking block stripped from assistant tool turn while tool_use preserved
    expect(cleaned[1].content.some((b) => b.type === 'thinking')).toBe(false);
    expect(cleaned[1].content.some((b) => b.type === 'tool_use' && b.id === 'tu_1')).toBe(true);
    // Latest user turn preserved
    expect(cleaned[cleaned.length - 1].content).toContain('p95Latency');
    resetDegradedSessionMemory();
  });

  it('requires a cross-family reviewer in reviewDiffScope and parses audit verdicts', async () => {
    await expect(
      reviewDiffScope(
        {
          task: 'Refactor callbacks to async/await',
          diff: '- const UA = "Chrome";\n+ const UA = "Bot";',
          authorRuntime: { provider: 'claude-code', model: 'claude-opus-5-6' },
          reviewerRuntime: { provider: 'anthropic', model: 'claude-sonnet-5-6' },
        },
        {
          createLlmClient: vi.fn(),
          createLlmAdapter: vi.fn(),
        },
      ),
    ).rejects.toThrow(/Cross-family reviewer required/);

    const fakeAdapter = {
      call: vi.fn().mockResolvedValue({
        responseMessage: {
          content: JSON.stringify({
            verdict: 'UNAUTHORIZED_REMOVAL',
            unauthorizedRemovals: ['Replaced Chrome User-Agent constant with Bot'],
            weakenedTests: [],
            unrequestedPolicyEdits: [],
            reason: 'Unrequested constant replacement',
          }),
        },
      }),
    };

    const res = await reviewDiffScope(
      {
        task: 'Refactor callbacks to async/await',
        diff: '- const UA = "Chrome";\n+ const UA = "Bot";',
        authorRuntime: { provider: 'claude-code', model: 'claude-opus-5-6' },
        reviewerRuntime: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
      },
      {
        createLlmClient: vi.fn().mockResolvedValue({}),
        createLlmAdapter: vi.fn().mockResolvedValue(fakeAdapter),
      },
    );

    expect(res.verdict).toBe('UNAUTHORIZED_REMOVAL');
    expect(res.crossFamily).toBe(true);
    expect(res.reviewerRuntime.provider).toBe('openai-codex');
  });
});
