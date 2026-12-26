import { describe, it, expect, vi } from 'vitest';
import {
  modelFamilyOf,
  validateExplicitModelPin,
  resolvePeerModel,
  formatModelLabel,
} from './peerModelResolver.js';

function makeDeps({
  settings = {},
  customIds = new Set(),
  credentials = {},
  downProviders = new Set(),
} = {}) {
  return {
    loadUserSettings: vi.fn(async () => settings),
    loadCustomProviderIds: vi.fn(async () => customIds),
    hasCredential: vi.fn(async (_uid, key) => Boolean(credentials[key])),
    getDefaultModelForProvider: (key) => ({
      'claude-code': 'claude-fable-5-2',
      anthropic: 'claude-opus-4-6',
      antigravity: 'gemini-4-neon',
      gemini: 'gemini-2.5-pro',
      openai: 'gpt-5',
      grokai: 'grok-4',
    }[key] || null),
    allProviderKeys: () => ['claude-code', 'anthropic', 'antigravity', 'gemini', 'openai', 'grokai'],
    isProviderDown: (key) => downProviders.has(key),
  };
}

describe('modelFamilyOf', () => {
  it('classifies frontier models by model id ahead of gateway provider', () => {
    expect(modelFamilyOf('Antigravity', 'gemini-4-neon')).toBe('google');
    expect(modelFamilyOf('Claude-Code', 'claude-fable-5-2')).toBe('anthropic');
    expect(modelFamilyOf('claude-code', 'claude-opus-5.6')).toBe('anthropic');
    expect(modelFamilyOf('openrouter', 'anthropic/claude-sonnet-4')).toBe('anthropic');
    expect(modelFamilyOf('openrouter', 'google/gemini-2.5-pro')).toBe('google');
    expect(modelFamilyOf('agnt', 'gpt-5.2')).toBe('openai');
    expect(modelFamilyOf('grokai', 'grok-4')).toBe('xai');
  });

  it('falls back to provider family when model id is opaque or absent', () => {
    expect(modelFamilyOf('Claude-Code', 'custom-alias')).toBe('anthropic');
    expect(modelFamilyOf('Antigravity', null)).toBe('google');
    expect(modelFamilyOf('openai-codex', '')).toBe('openai');
  });
});

describe('validateExplicitModelPin', () => {
  it('canonicalizes display names and accepts explicit models', () => {
    const res = validateExplicitModelPin({ provider: 'Claude-Code', model: 'claude-fable-5-2' });
    expect(res).toMatchObject({ ok: true, provider: 'claude-code', model: 'claude-fable-5-2', family: 'anthropic' });
  });

  it('rejects unknown providers and missing providers', () => {
    expect(validateExplicitModelPin({ provider: 'nonexistent-vendor', model: 'foo' }).ok).toBe(false);
    expect(validateExplicitModelPin({ model: 'claude-fable-5-2' }).ok).toBe(false);
  });

  it('uses fallbackProvider when only model is given', () => {
    const res = validateExplicitModelPin({ model: 'gemini-4-neon', fallbackProvider: 'Antigravity' });
    expect(res).toMatchObject({ ok: true, provider: 'antigravity', model: 'gemini-4-neon', family: 'google' });
  });
});

describe('resolvePeerModel', () => {
  const dualUserSettings = {
    selectedProvider: 'Antigravity',
    selectedModel: 'gemini-4-neon',
    fallbackProviders: JSON.stringify([{ provider: 'Claude-Code', model: 'claude-fable-5-2' }]),
  };

  it('resolves Neon -> Opus from the user fallback chain', async () => {
    const deps = makeDeps({ settings: dualUserSettings });
    const peer = await resolvePeerModel(
      { userId: 'u1', currentProvider: 'Antigravity', currentModel: 'gemini-4-neon' },
      deps,
    );
    expect(peer).toEqual({
      provider: 'claude-code',
      model: 'claude-fable-5-2',
      family: 'anthropic',
      source: 'fallback',
    });
  });

  it('resolves Opus -> Neon in reverse from the account default', async () => {
    const deps = makeDeps({ settings: dualUserSettings });
    const peer = await resolvePeerModel(
      { userId: 'u1', currentProvider: 'claude-code', currentModel: 'claude-fable-5-2' },
      deps,
    );
    expect(peer).toEqual({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      family: 'google',
      source: 'default',
    });
  });

  it('skips same-family fallbacks and falls through to connected credentials', async () => {
    const deps = makeDeps({
      settings: {
        selectedProvider: 'Antigravity',
        selectedModel: 'gemini-4-neon',
        fallbackProviders: JSON.stringify([{ provider: 'Gemini', model: 'gemini-2.5-pro' }]),
      },
      credentials: { openai: true },
    });
    const peer = await resolvePeerModel(
      { userId: 'u1', currentProvider: 'antigravity', currentModel: 'gemini-4-neon' },
      deps,
    );
    expect(peer).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      family: 'openai',
      source: 'credentials',
    });
  });

  it('skips unhealthy providers and returns null when no cross-family peer is available', async () => {
    const deps = makeDeps({
      settings: dualUserSettings,
      downProviders: new Set(['claude-code']),
    });
    const peer = await resolvePeerModel(
      { userId: 'u1', currentProvider: 'antigravity', currentModel: 'gemini-4-neon', includeCredentials: false },
      deps,
    );
    expect(peer).toBeNull();
  });
});

describe('formatModelLabel', () => {
  it('prefers model id and falls back to provider', () => {
    expect(formatModelLabel('antigravity', 'gemini-4-neon')).toBe('gemini-4-neon');
    expect(formatModelLabel('claude-code', '')).toBe('claude-code');
  });
});
