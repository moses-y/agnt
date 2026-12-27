import { describe, it, expect, vi, beforeEach } from 'vitest';

const buildPromptSectionMock = vi.fn();

vi.mock('../../models/UserProfileMemoryModel.js', () => ({
  default: {
    buildPromptSection: (...args) => buildPromptSectionMock(...args),
  },
}));

vi.mock('../../models/AgentMemoryModel.js', () => ({
  default: {
    searchRelevant: vi.fn(async () => []),
  },
}));

vi.mock('../../models/UserModel.js', () => ({
  default: {
    getUserSettings: vi.fn(async () => ({ customInstructions: '', asyncToolsEnabled: false })),
  },
}));

vi.mock('../SkillService.js', () => ({
  collectCatalogEntries: vi.fn(async () => []),
  buildSkillCatalog: vi.fn(() => ''),
  buildSkillActivationInstructions: vi.fn(() => ''),
}));

vi.mock('./workspaceContext.js', () => ({
  loadWorkspaceContextSection: vi.fn(async () => ''),
}));

vi.mock('./system-prompts/conversationRole.js', () => ({
  loadConversationRoleSection: vi.fn(async () => ''),
  withoutMainChatOnlyTools: (tools) => tools,
}));

import { getChatConfig } from './chatConfigs.js';
import { serializeConversationState, reviveConversationState } from './conversationStateStore.js';

describe('chatConfigs always-on user profile freezing', () => {
  beforeEach(() => {
    buildPromptSectionMock.mockReset();
  });

  it('injects the always-on profile on turn 1 and keeps it frozen across turns', async () => {
    buildPromptSectionMock.mockResolvedValueOnce(
      '## Always-On User Profile\n\n### Standing Rules\n- Keep replies brief.'
    );
    const config = getChatConfig('orchestrator');
    const context = {
      userId: 'user-1',
      latestUserMessage: 'hello',
      toolSchemas: [],
      normalizedProvider: 'antigravity',
    };

    const promptTurn1 = await config.buildSystemPrompt(context);
    expect(promptTurn1).toContain('## Always-On User Profile');
    expect(promptTurn1).toContain('Keep replies brief.');
    expect(buildPromptSectionMock).toHaveBeenCalledTimes(1);

    // Even if DB changes mid-conversation, turn 2 must stay byte-identical for prompt cache.
    buildPromptSectionMock.mockResolvedValueOnce('## Always-On User Profile\n\n### Standing Rules\n- Different rule.');
    const promptTurn2 = await config.buildSystemPrompt(context);
    expect(promptTurn2).toBe(promptTurn1);
    expect(buildPromptSectionMock).toHaveBeenCalledTimes(1);

    // Durable serialization preserves _frozenProfileSection across restarts.
    const serialized = serializeConversationState(context);
    const revived = reviveConversationState(serialized);
    expect(revived._frozenProfileSection).toBe(context._frozenProfileSection);
  });

  it('skips user profile when runtime prompt.memory is false', async () => {
    buildPromptSectionMock.mockResolvedValue('## Always-On User Profile\n- Rule');
    const config = getChatConfig('orchestrator');
    const context = {
      userId: 'user-1',
      latestUserMessage: 'hello',
      toolSchemas: [],
      runtime: { prompt: { memory: false } },
    };

    const prompt = await config.buildSystemPrompt(context);
    expect(prompt).not.toContain('## Always-On User Profile');
    expect(buildPromptSectionMock).not.toHaveBeenCalled();
  });
});
