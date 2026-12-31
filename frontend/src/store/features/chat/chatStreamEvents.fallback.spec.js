import { describe, it, expect, vi } from 'vitest';
import {
  handleScopedStreamEvent,
  formatModelFallbackTag,
  formatModelRefusalTag,
} from './chatStreamEvents.js';

describe('chatStreamEvents model fallback & refusal badges', () => {
  it('tags the assistant message on provider_fallback with explicit assistantMessageId', () => {
    const commit = vi.fn();
    handleScopedStreamEvent(
      { commit, state: { conversations: {} }, dispatch: vi.fn() },
      'provider_fallback',
      {
        assistantMessageId: 'asst-1',
        from: { provider: 'claude-code', model: 'claude-opus-5-6' },
        to: { provider: 'claude-code', model: 'claude-opus-4-8' },
        category: 'frontier_llm',
      },
      'conv-1',
    );
    expect(commit).toHaveBeenCalledWith('SCOPED_ADD_MESSAGE_METADATA', {
      conversationId: 'conv-1',
      messageId: 'asst-1',
      tag: 'Fallback: claude-opus-5-6 → claude-opus-4-8 (frontier_llm)',
    });
  });

  it('falls back to tagging the latest assistant message when assistantMessageId is omitted', () => {
    const commit = vi.fn();
    const state = {
      conversations: {
        'conv-1': {
          messages: [
            { id: 'u-1', role: 'user' },
            { id: 'a-latest', role: 'assistant' },
          ],
        },
      },
    };
    handleScopedStreamEvent(
      { commit, state, dispatch: vi.fn() },
      'provider_fallback',
      {
        from: { provider: 'anthropic', model: 'claude-opus-5-6' },
        to: { provider: 'openai', model: 'gpt-6.3-astra' },
      },
      'conv-1',
    );
    expect(commit).toHaveBeenCalledWith('SCOPED_ADD_MESSAGE_METADATA', {
      conversationId: 'conv-1',
      messageId: 'a-latest',
      tag: 'Fallback: claude-opus-5-6 → gpt-6.3-astra',
    });
  });

  it('tags the assistant message on model_refusal', () => {
    const commit = vi.fn();
    handleScopedStreamEvent(
      { commit, state: { conversations: {} }, dispatch: vi.fn() },
      'model_refusal',
      {
        assistantMessageId: 'asst-2',
        model: 'claude-opus-5-6',
        category: 'cryptanalysis',
      },
      'conv-1',
    );
    expect(commit).toHaveBeenCalledWith('SCOPED_ADD_MESSAGE_METADATA', {
      conversationId: 'conv-1',
      messageId: 'asst-2',
      tag: 'Model refusal (cryptanalysis)',
    });
  });

  it('formats fallback and refusal tags cleanly without optional fields', () => {
    expect(formatModelFallbackTag({ to: { model: 'claude-opus-4-8' } })).toBe('Fallback: claude-opus-4-8');
    expect(formatModelRefusalTag({})).toBe('Model refusal');
  });
});
