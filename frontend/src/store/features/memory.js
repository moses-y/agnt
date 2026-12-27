import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';
import { getAuthToken } from '@/utils/apiFetch.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export function createMemoryActions({ guardSession = false } = {}) {
  const fetchList = (path) => async ({ commit }) => {
    const token = guardSession ? getAuthToken() : null;
    return runStoreAction(commit, async () => {
      const data = await api(path);
      if (guardSession && token !== getAuthToken()) return [];
      commit('SET_AGENT_MEMORIES', data.memories);
      return data.memories;
    }, { fallback: [] });
  };

  return {
    fetchAllMemories: fetchList('/insights/memory'),
    fetchAgentMemories({ commit }, agentId) {
      return fetchList(`/insights/memory/${agentId}`)({ commit });
    },
    async addAgentMemory({ dispatch }, { agentId, memoryType, content }) {
      const data = await api(`/insights/memory/${agentId || 'orchestrator'}`, {
        method: 'POST',
        body: { memoryType, content },
      });
      await dispatch('fetchAllMemories');
      return data.id;
    },
    async updateAgentMemory({ dispatch }, { id, content, relevanceScore, memoryType, agentId }) {
      await api(`/insights/memory/entry/${id}`, {
        method: 'PUT',
        parse: 'none',
        body: { content, relevanceScore, memoryType },
      });
      if (guardSession) await dispatch(agentId ? 'fetchAgentMemories' : 'fetchAllMemories', agentId);
      else if (agentId) dispatch('fetchAgentMemories', agentId);
    },
    async deleteAgentMemory({ dispatch }, { id, agentId }) {
      await api(`/insights/memory/entry/${id}`, { method: 'DELETE', parse: 'none' });
      if (agentId) dispatch('fetchAgentMemories', agentId);
    },
    deleteOrphanedMemories() {
      return api('/insights/memory/orphaned', { method: 'DELETE' });
    },

    async fetchProfileMemory({ commit }) {
      const token = guardSession ? getAuthToken() : null;
      return runStoreAction(commit, async () => {
        const data = await api('/memory/profile');
        if (guardSession && token !== getAuthToken()) return [];
        commit('SET_PROFILE_ITEMS', data.items || []);
        commit('SET_PROFILE_META', {
          promptChars: data.promptChars || 0,
          maxChars: data.maxChars || 4000,
        });
        return data.items || [];
      }, { fallback: [] });
    },
    async addProfileMemory({ dispatch }, payload) {
      const data = await api('/memory/profile', {
        method: 'POST',
        body: payload,
      });
      await dispatch('fetchProfileMemory');
      return data;
    },
    async updateProfileMemory({ dispatch }, { id, ...patch }) {
      const data = await api(`/memory/profile/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: patch,
      });
      await dispatch('fetchProfileMemory');
      return data;
    },
    async deleteProfileMemory({ dispatch }, id) {
      await api(`/memory/profile/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      await dispatch('fetchProfileMemory');
    },
  };
}

export default {
  namespaced: true,
  state: {
    agentMemories: [],
    profileItems: [],
    profileMeta: { promptChars: 0, maxChars: 4000 },
    error: null,
  },
  mutations: {
    SET_AGENT_MEMORIES(state, rows) { state.agentMemories = rows || []; },
    SET_PROFILE_ITEMS(state, rows) { state.profileItems = rows || []; },
    SET_PROFILE_META(state, meta) { state.profileMeta = meta || { promptChars: 0, maxChars: 4000 }; },
    SET_ERROR(state, error) { state.error = error; },
  },
  actions: createMemoryActions({ guardSession: true }),
  getters: {
    agentMemories: (state) => state.agentMemories,
    profileItems: (state) => state.profileItems,
    profileMeta: (state) => state.profileMeta,
    error: (state) => state.error,
  },
};
