/**
 * peerModelResolver.js — cross-family peer model selection & pin validation.
 *
 * Shared by:
 *   - start_chat / continue_chat (peer_family: true or explicit provider/model)
 *   - semanticWorkReview (cross-family verification of finished work)
 *   - Dual Mode (blind parallel primary + peer analysis + synthesis)
 *
 * Only ever selects from providers the user has actually configured
 * (fallback chain -> account default -> connected credentials). Never invents
 * an unconfigured vendor or persists changes to the account default.
 */

import {
  parseFallbackList,
  resolveProviderKey,
  isKnownProvider,
  resolveTierModel,
} from '../ai/ProviderFallback.js';
import { getRecommendedModels } from '../ai/providerConfigs.js';
import * as ProviderRegistry from '../ai/ProviderRegistry.js';
import { providerHealth } from '../ai/providerHealth.js';
import CustomOpenAIProviderService from '../ai/CustomOpenAIProviderService.js';
import AuthManager from '../auth/AuthManager.js';
import UserModel from '../../models/UserModel.js';

const MODEL_FAMILY_PATTERNS = [
  ['anthropic', /(?:^|[/:_-])(?:claude|opus|sonnet|haiku|fable)(?:$|[-._/d])/i],
  ['google', /(?:^|[/:_-])(?:gemini|gemma|palm)(?:$|[-._/d])/i],
  ['openai', /(?:^|[/:_-])(?:gpt|chatgpt|codex|o1|o3|o4)(?:$|[-._/d])/i],
  ['xai', /(?:^|[/:_-])grok(?:$|[-._/d])/i],
  ['deepseek', /deepseek/i],
  ['moonshot', /(?:^|[/:_-])(?:kimi|moonshot)(?:$|[-._/d])/i],
  ['qwen', /(?:^|[/:_-])qwen/i],
  ['meta', /(?:^|[/:_-])llama/i],
  ['mistral', /(?:^|[/:_-])(?:mistral|mixtral|codestral|pixtral)/i],
  ['zhipu', /(?:^|[/:_-])glm(?:$|[-._/d])/i],
  ['minimax', /minimax/i],
  ['cohere', /(?:^|[/:_-])(?:command-r|cohere)/i],
];

const PROVIDER_FAMILY_MAP = Object.freeze({
  anthropic: 'anthropic',
  'claude-code': 'anthropic',
  gemini: 'google',
  antigravity: 'google',
  openai: 'openai',
  'openai-codex': 'openai',
  grokai: 'xai',
  'grok-build': 'xai',
  deepseek: 'deepseek',
  kimi: 'moonshot',
  'kimi-code': 'moonshot',
  'meta-llama': 'meta',
  mistral: 'mistral',
  zai: 'zhipu',
  minimax: 'minimax',
  cohere: 'cohere',
});

const FRONTIER_PROVIDER_ORDER = [
  'claude-code',
  'anthropic',
  'antigravity',
  'gemini',
  'openai-codex',
  'openai',
  'grokai',
  'grok-build',
  'deepseek',
];

function familyFromModel(model) {
  const text = typeof model === 'string' ? model.trim() : '';
  if (!text) return null;
  for (const [family, pattern] of MODEL_FAMILY_PATTERNS) {
    if (pattern.test(text)) return family;
  }
  return null;
}

function familyFromProvider(provider) {
  const key = resolveProviderKey(provider);
  if (!key) return null;
  return PROVIDER_FAMILY_MAP[key] || key;
}

/**
 * Determine the model family for a provider/model pair. Inspects the model id
 * first so multi-family gateways (e.g. openrouter, agnt, antigravity) resolve
 * to the underlying model's family rather than the gateway's name.
 */
export function modelFamilyOf(provider, model) {
  return familyFromModel(model) || familyFromProvider(provider);
}

/** Short human-readable label for a provider/model pair. */
export function formatModelLabel(provider, model) {
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel) return cleanModel;
  return typeof provider === 'string' ? provider.trim() : 'unknown';
}

/**
 * Validate and canonicalize an explicit provider/model pin request.
 */
export function validateExplicitModelPin({ provider, model, fallbackProvider = null, customProviderIds = null } = {}) {
  const rawProvider = typeof provider === 'string' && provider.trim() ? provider.trim() : fallbackProvider;
  const rawModel = typeof model === 'string' && model.trim() ? model.trim() : null;
  if (!rawProvider) {
    return { ok: false, error: 'provider is required when pinning a model.' };
  }

  const canonicalProvider = resolveProviderKey(rawProvider) || rawProvider.trim().toLowerCase();
  if (!isKnownProvider(canonicalProvider, customProviderIds)) {
    return { ok: false, error: `Unknown provider "${rawProvider}".` };
  }

  const resolvedModel = rawModel || resolveTierModel(canonicalProvider, null);
  if (!resolvedModel) {
    return { ok: false, error: `Could not determine a default model for provider "${canonicalProvider}". Pass model explicitly.` };
  }

  return {
    ok: true,
    provider: canonicalProvider,
    model: resolvedModel,
    family: modelFamilyOf(canonicalProvider, resolvedModel),
  };
}

function normalizeCandidate(candidate, customProviderIds) {
  if (!candidate?.provider) return null;
  const canonicalProvider = resolveProviderKey(candidate.provider) || String(candidate.provider).trim().toLowerCase();
  if (!canonicalProvider || !isKnownProvider(canonicalProvider, customProviderIds)) return null;
  const resolvedModel = candidate.model || resolveTierModel(canonicalProvider, null);
  if (!resolvedModel) return null;
  return {
    provider: canonicalProvider,
    model: resolvedModel,
    family: modelFamilyOf(canonicalProvider, resolvedModel),
    source: candidate.source,
  };
}

function isUsablePeer(normalized, currentFamily, isDown) {
  if (!normalized || !normalized.family) return false;
  if (currentFamily && normalized.family === currentFamily) return false;
  if (typeof isDown === 'function' && isDown(normalized.provider)) return false;
  return true;
}

async function defaultDeps() {
  return {
    loadUserSettings: (userId) => UserModel.getUserSettings(userId),
    loadCustomProviderIds: async (userId) => {
      try {
        const list = await CustomOpenAIProviderService.getUserProviders(userId);
        return new Set((list || []).map((p) => String(p.id).toLowerCase()));
      } catch {
        return new Set();
      }
    },
    hasCredential: async (userId, providerKey) => Boolean(await AuthManager._getApiKey(userId, providerKey)),
    getDefaultModelForProvider: (providerKey) => {
      const rec = getRecommendedModels(providerKey);
      if (rec?.length) return rec[0];
      const text = ProviderRegistry.getTextModels(providerKey);
      return text?.length ? text[0] : resolveTierModel(providerKey, null);
    },
    allProviderKeys: () => Object.keys(ProviderRegistry.PROVIDER_CAPABILITIES),
    isProviderDown: (providerKey) => providerHealth.isProviderDown?.(providerKey) === true,
  };
}

async function findCredentialPeer(userId, currentFamily, deps) {
  if (typeof deps.hasCredential !== 'function') return null;
  const allKeys = typeof deps.allProviderKeys === 'function' ? deps.allProviderKeys() : [];
  const ordered = [
    ...FRONTIER_PROVIDER_ORDER.filter((k) => allKeys.includes(k)),
    ...allKeys.filter((k) => !FRONTIER_PROVIDER_ORDER.includes(k)),
  ];

  for (const key of ordered) {
    if (typeof deps.isProviderDown === 'function' && deps.isProviderDown(key)) continue;
    const model = deps.getDefaultModelForProvider?.(key);
    if (!model) continue;
    const family = modelFamilyOf(key, model);
    if (currentFamily && family === currentFamily) continue;
    try {
      if (await deps.hasCredential(userId, key)) {
        return { provider: key, model, family, source: 'credentials' };
      }
    } catch {
      // Skip providers whose credential check fails
    }
  }
  return null;
}

/**
 * Resolve the best configured cross-family peer model for a user.
 *
 * Resolution order:
 *   1. User's configured fallback_providers (first cross-family healthy tier)
 *   2. User's account default provider/model (handles the reverse direction
 *      when the active conversation is pinned to a fallback model)
 *   3. Connected provider credentials (frontier order, when includeCredentials)
 *
 * @returns {Promise<{provider: string, model: string, family: string, source: string}|null>}
 */
export async function resolvePeerModel(
  { userId, currentProvider, currentModel, includeCredentials = true } = {},
  injected = null,
) {
  if (!userId) return null;
  const deps = injected || (await defaultDeps());
  const currentFamily = modelFamilyOf(currentProvider, currentModel);

  let settings = null;
  try {
    settings = await deps.loadUserSettings(userId);
  } catch {
    settings = null;
  }

  const customProviderIds = deps.loadCustomProviderIds
    ? await deps.loadCustomProviderIds(userId).catch(() => new Set())
    : new Set();

  const candidates = [];
  if (settings?.fallbackProviders) {
    for (const tier of parseFallbackList(settings.fallbackProviders)) {
      candidates.push({ ...tier, source: 'fallback' });
    }
  }
  if (settings?.selectedProvider) {
    candidates.push({
      provider: settings.selectedProvider,
      model: settings.selectedModel || null,
      source: 'default',
    });
  }

  for (const raw of candidates) {
    const normalized = normalizeCandidate(raw, customProviderIds);
    if (isUsablePeer(normalized, currentFamily, deps.isProviderDown)) {
      return normalized;
    }
  }

  if (includeCredentials) {
    return findCredentialPeer(userId, currentFamily, deps);
  }
  return null;
}

export default {
  modelFamilyOf,
  formatModelLabel,
  validateExplicitModelPin,
  resolvePeerModel,
};
