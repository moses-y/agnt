import { describe, it, expect, vi } from 'vitest';
import chat from './chat.js';

function makeState() {
  return typeof chat.state === 'function' ? chat.state() : structuredClone(chat.state);
}

describe('remote streaming handoff and concurrency guard', () => {
  const CONV = 'conv-followup-1';

  it('clears isRemoteStreaming when reattach claims the conversation or local SSE starts/ends', () => {
    const state = makeState();
    chat.mutations.ENSURE_CONVERSATION(state, CONV);
    chat.mutations.SET_ACTIVE_CONVERSATION(state, CONV);

    // Socket.IO chat:message_start arrives before run:started triggers reattach
    chat.mutations.SCOPED_SET_REMOTE_STREAMING(state, { conversationId: CONV, value: true });
    expect(state.conversations[CONV].isRemoteStreaming).toBe(true);
    expect(state.isRemoteStreaming).toBe(true);

    // Reattach claims the slot -> remote flag clears so it can never wedge on ignored message_end
    chat.mutations.SCOPED_SET_REATTACHING(state, { conversationId: CONV, value: true });
    expect(state.conversations[CONV].isRemoteStreaming).toBe(false);
    expect(state.isRemoteStreaming).toBe(false);

    // Also cleared when local SSE starts or stops directly
    chat.mutations.SCOPED_SET_REMOTE_STREAMING(state, { conversationId: CONV, value: true });
    chat.mutations.SCOPED_SET_STREAMING(state, { conversationId: CONV, value: true });
    expect(state.conversations[CONV].isRemoteStreaming).toBe(false);
    expect(state.isRemoteStreaming).toBe(false);

    chat.mutations.SCOPED_SET_REMOTE_STREAMING(state, { conversationId: CONV, value: true });
    chat.mutations.SCOPED_SET_STREAMING(state, { conversationId: CONV, value: false });
    expect(state.conversations[CONV].isRemoteStreaming).toBe(false);
    expect(state.isRemoteStreaming).toBe(false);
  });

  it('blocks a duplicate POST /chat while a conversation has isRemoteStreaming active', async () => {
    const state = makeState();
    chat.mutations.ENSURE_CONVERSATION(state, CONV);
    chat.mutations.SET_ACTIVE_CONVERSATION(state, CONV);
    chat.mutations.SCOPED_SET_REMOTE_STREAMING(state, { conversationId: CONV, value: true });

    const commit = vi.fn();
    const dispatch = vi.fn();
    const returned = await chat.actions.startStreamingConversation(
      { commit, state, dispatch, rootState: {} },
      { userInput: 'hello during remote run', conversationId: CONV },
    );

    expect(returned).toBe(CONV);
    expect(commit).not.toHaveBeenCalledWith('SCOPED_SET_STREAMING', expect.anything());
  });
});
