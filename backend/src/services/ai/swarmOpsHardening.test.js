import { describe, it, expect, beforeEach } from 'vitest';
import { classifyFailure, runWithFallback } from './ProviderFallback.js';
import { createProviderHealth } from './providerHealth.js';
import { modelsForProvider, NEVER_AUTO_ROUTE } from './kernel/routingCandidates.js';
import { getProviderConfig } from './providerConfigs.js';

describe('swarm ops hardening — routing, deprecation, and model cooldowns', () => {
  it('excludes deprecated gpt-5-nano from openai fallbackModels and routing candidates', () => {
    const cfg = getProviderConfig('openai');
    expect(cfg.fallbackModels).not.toContain('gpt-5-nano');
    expect(cfg.modelMetadata['gpt-5-nano']?.deprecated).toBe(true);
    expect(modelsForProvider('openai', 10)).not.toContain('gpt-5-nano');
  });

  it('excludes chutes and kimi-code from automatic dynamic routing', () => {
    expect(NEVER_AUTO_ROUTE.has('chutes')).toBe(true);
    expect(NEVER_AUTO_ROUTE.has('kimi-code')).toBe(true);
    expect(NEVER_AUTO_ROUTE.has('local')).toBe(true);
  });

  it('classifies deprecated model 404 responses as model_unavailable', () => {
    expect(
      classifyFailure('404 The model `gpt-5-nano` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations')
    ).toBe('model_unavailable');
    expect(classifyFailure('Model foo-1 is deprecated and has been retired')).toBe('model_unavailable');
  });

  it('cools down only the unavailable model for 24h without marking the provider down', async () => {
    let now = 1_750_000_000_000;
    const health = createProviderHealth({ now: () => now });
    const userHealth = health.forUser('u1');

    const { tier, attempts } = await runWithFallback({
      chain: [
        { provider: 'openai', model: 'gpt-5-nano', tier: 0, primary: true },
        { provider: 'openai', model: 'gpt-4.1-nano', tier: 1, primary: false },
      ],
      health: userHealth,
      runOne: async (t) => {
        if (t.model === 'gpt-5-nano') {
          return {
            responseMessage: null,
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: '404 The model `gpt-5-nano` has been deprecated',
          };
        }
        return { responseMessage: { content: 'ok' }, toolCalls: [] };
      },
    });

    expect(tier.model).toBe('gpt-4.1-nano');
    expect(attempts.map((a) => [a.model, a.failed, a.reason])).toEqual([
      ['gpt-5-nano', true, 'model_unavailable'],
      ['gpt-4.1-nano', false, null],
    ]);
    expect(userHealth.isAvailable('openai')).toBe(true);
    expect(userHealth.isModelAvailable('openai', 'gpt-5-nano')).toBe(false);
    expect(userHealth.isModelAvailable('openai', 'gpt-4.1-nano')).toBe(true);

    // After 24h+1s, model enters trial
    now += 24 * 60 * 60_000 + 1000;
    expect(userHealth.modelStatus('openai', 'gpt-5-nano').state).toBe('trial');
    expect(userHealth.isModelAvailable('openai', 'gpt-5-nano')).toBe(true);
  });
});
