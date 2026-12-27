import { describe, it, expect, vi, beforeEach } from 'vitest';

const storeJsonMock = vi.fn();
vi.mock('@/store/_utils/storeApi.js', () => ({
  storeJson: (...args) => storeJsonMock(...args),
  runStoreAction: async (_commit, fn, { fallback } = {}) => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  },
}));

vi.mock('@/utils/apiFetch.js', () => ({
  getAuthToken: () => 'tok-1',
}));

import memoryModule from './memory.js';

describe('memory store always-on profile actions', () => {
  beforeEach(() => {
    storeJsonMock.mockReset();
  });

  it('fetches, creates, updates, and deletes profile items via /memory/profile', async () => {
    const state = {
      agentMemories: [],
      profileItems: [],
      profileMeta: { promptChars: 0, maxChars: 4000 },
      error: null,
    };
    const commit = (type, payload) => memoryModule.mutations[type](state, payload);
    const dispatch = (action, payload) => memoryModule.actions[action]({ commit, dispatch, state }, payload);

    storeJsonMock.mockResolvedValueOnce({
      items: [{ id: 'prof-1', kind: 'rule', category: 'rule', content: 'Rule A' }],
      promptChars: 120,
      maxChars: 4000,
    });
    await dispatch('fetchProfileMemory');
    expect(state.profileItems).toHaveLength(1);
    expect(state.profileMeta.promptChars).toBe(120);

    storeJsonMock
      .mockResolvedValueOnce({ item: { id: 'prof-2' }, supersededId: null })
      .mockResolvedValueOnce({ items: [{ id: 'prof-1' }, { id: 'prof-2' }], promptChars: 180, maxChars: 4000 });
    await dispatch('addProfileMemory', { kind: 'fact', category: 'account', content: 'Fact B' });
    expect(storeJsonMock).toHaveBeenCalledWith('/memory/profile', expect.objectContaining({ method: 'POST' }));
    expect(state.profileItems).toHaveLength(2);

    storeJsonMock
      .mockResolvedValueOnce({ item: { id: 'prof-2', content: 'Fact B2' } })
      .mockResolvedValueOnce({ items: [{ id: 'prof-1' }, { id: 'prof-2', content: 'Fact B2' }], promptChars: 182, maxChars: 4000 });
    await dispatch('updateProfileMemory', { id: 'prof-2', content: 'Fact B2' });
    expect(storeJsonMock).toHaveBeenCalledWith('/memory/profile/prof-2', expect.objectContaining({ method: 'PUT' }));

    storeJsonMock
      .mockResolvedValueOnce({ deleted: true })
      .mockResolvedValueOnce({ items: [{ id: 'prof-1' }], promptChars: 120, maxChars: 4000 });
    await dispatch('deleteProfileMemory', 'prof-2');
    expect(storeJsonMock).toHaveBeenCalledWith('/memory/profile/prof-2', expect.objectContaining({ method: 'DELETE' }));
    expect(state.profileItems).toHaveLength(1);
  });
});
