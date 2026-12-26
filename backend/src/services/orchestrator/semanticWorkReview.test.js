import { describe, it, expect, vi } from 'vitest';
import { reviewWorkSemantics } from './semanticWorkReview.js';

function makeAuthority() {
  return {
    authToken: 'Bearer test-token',
    run: vi.fn(async (fn) => fn()),
  };
}

function makeHistory(provider = 'antigravity', model = 'gemini-4-neon') {
  return {
    runtimeSelection: { provider, model },
    finalContent: 'Implemented the fix and ran tests.',
    messages: [
      { role: 'user', content: 'Fix the parser bug and verify with tests.' },
      { role: 'assistant', content: 'Implemented the fix and ran tests.' },
    ],
  };
}

describe('reviewWorkSemantics (cross-family verification)', () => {
  it('routes semantic review to the opposite configured model family', async () => {
    const called = [];
    const deps = {
      resolvePeerModel: vi.fn(async () => ({
        provider: 'claude-code',
        model: 'claude-fable-5-2',
        family: 'anthropic',
        source: 'fallback',
      })),
      createLlmClient: vi.fn(async (provider) => ({ provider })),
      createLlmAdapter: vi.fn(async (provider, _client, model) => ({
        call: vi.fn(async () => {
          called.push({ provider, model });
          return {
            responseMessage: {
              content: JSON.stringify({
                complete: false,
                unmet: ['No test output shown in transcript'],
                reason: 'Claimed tests ran without tool evidence',
              }),
            },
            usage: { inputTokens: 100, outputTokens: 30 },
          };
        }),
      })),
    };

    const verdict = await reviewWorkSemantics(
      {
        work: { id: 'work-1', owner_id: 'user-1', objective: 'Fix parser bug and verify' },
        history: makeHistory('antigravity', 'gemini-4-neon'),
        authority: makeAuthority(),
      },
      deps,
    );

    expect(called).toEqual([{ provider: 'claude-code', model: 'claude-fable-5-2' }]);
    expect(verdict).toMatchObject({
      complete: false,
      unmet: ['No test output shown in transcript'],
      kind: 'judgment',
      crossFamily: true,
      reviewerRuntime: { provider: 'claude-code', model: 'claude-fable-5-2' },
      workerRuntime: { provider: 'antigravity', model: 'gemini-4-neon' },
    });
  });

  it('falls back to the worker runtime when no cross-family peer is configured', async () => {
    const called = [];
    const deps = {
      resolvePeerModel: vi.fn(async () => null),
      createLlmClient: vi.fn(async (provider) => ({ provider })),
      createLlmAdapter: vi.fn(async (provider, _client, model) => ({
        call: vi.fn(async () => {
          called.push({ provider, model });
          return {
            responseMessage: { content: '{"complete":true,"unmet":[],"reason":"Verified."}' },
          };
        }),
      })),
    };

    const verdict = await reviewWorkSemantics(
      {
        work: { id: 'work-2', owner_id: 'user-1', objective: 'Answer a question' },
        history: makeHistory('antigravity', 'gemini-4-neon'),
        authority: makeAuthority(),
      },
      deps,
    );

    expect(called).toEqual([{ provider: 'antigravity', model: 'gemini-4-neon' }]);
    expect(verdict.crossFamily).toBe(false);
    expect(verdict.reviewerRuntime).toEqual({ provider: 'antigravity', model: 'gemini-4-neon' });
  });

  it('falls back once to worker runtime if the cross-family reviewer fails', async () => {
    const called = [];
    const deps = {
      resolvePeerModel: vi.fn(async () => ({
        provider: 'claude-code',
        model: 'claude-fable-5-2',
        family: 'anthropic',
      })),
      createLlmClient: vi.fn(async (provider) => {
        if (provider === 'claude-code') throw new Error('peer rate limited');
        return { provider };
      }),
      createLlmAdapter: vi.fn(async (provider, _client, model) => ({
        call: vi.fn(async () => {
          called.push({ provider, model });
          return {
            responseMessage: { content: '{"complete":true,"unmet":[],"reason":"Done"}' },
          };
        }),
      })),
    };

    const verdict = await reviewWorkSemantics(
      {
        work: { id: 'work-3', owner_id: 'user-1', objective: 'Check' },
        history: makeHistory('antigravity', 'gemini-4-neon'),
        authority: makeAuthority(),
      },
      deps,
    );

    expect(called).toEqual([{ provider: 'antigravity', model: 'gemini-4-neon' }]);
    expect(verdict.crossFamily).toBe(false);
    expect(verdict.complete).toBe(true);
  });

  it('rejects missing runtimeSelection and contradictory reviews', async () => {
    await expect(
      reviewWorkSemantics({ work: { id: 'w' }, history: { messages: [] }, authority: makeAuthority() }),
    ).rejects.toThrow('Pinned reviewer runtime required');

    const deps = {
      resolvePeerModel: vi.fn(async () => null),
      createLlmClient: vi.fn(async () => ({})),
      createLlmAdapter: vi.fn(async () => ({
        call: vi.fn(async () => ({
          responseMessage: { content: '{"complete":true,"unmet":["still broken"],"reason":"contradiction"}' },
        })),
      })),
    };
    await expect(
      reviewWorkSemantics(
        { work: { id: 'w', owner_id: 'u', objective: 'x' }, history: makeHistory(), authority: makeAuthority() },
        deps,
      ),
    ).rejects.toThrow('Contradictory completion review');
  });
});
