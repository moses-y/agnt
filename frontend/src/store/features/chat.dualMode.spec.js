import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import chatModule from './chat.js';
import { streamChat } from '@/services/chatService.js';

describe('chat store Dual Mode toggle', () => {
  it('defaults to false and toggles cleanly via mutations', () => {
    const state = { ...chatModule.state };
    expect(state.dualMode).toBe(false);

    chatModule.mutations.TOGGLE_DUAL_MODE(state);
    expect(state.dualMode).toBe(true);

    chatModule.mutations.TOGGLE_DUAL_MODE(state);
    expect(state.dualMode).toBe(false);

    chatModule.mutations.SET_DUAL_MODE(state, true);
    expect(state.dualMode).toBe(true);
  });
});

describe('chatService.streamChat dualMode forwarding', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn(async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({ done: true, value: undefined }),
        }),
      },
    }));
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('includes dualMode: true when enabled and omits it when false', async () => {
    await streamChat({
      chatType: 'orchestrator',
      message: 'Compare architectures',
      dualMode: true,
      onEvent: () => {},
    });
    const bodyOn = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(bodyOn.dualMode).toBe(true);

    await streamChat({
      chatType: 'orchestrator',
      message: 'Quick question',
      dualMode: false,
      onEvent: () => {},
    });
    const bodyOff = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(bodyOff.dualMode).toBeUndefined();
  });
});
