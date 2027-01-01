import { describe, it, expect } from 'vitest';
import { sanitizeShellEnv, SCRUBBED_PROVIDER_ENV_KEYS } from './shellEnvGuard.js';

describe('shellEnvGuard', () => {
  it('removes upstream provider API keys while preserving normal dev environment variables', () => {
    const raw = {
      PATH: '/usr/bin',
      NODE_PATH: '/workspace/node_modules',
      PYTHONUTF8: '1',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      OPENAI_API_KEY: 'sk-openai-test',
      GEMINI_API_KEY: 'gm-test',
      OPENROUTER_API_KEY: 'or-test',
    };
    const clean = sanitizeShellEnv(raw);
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.NODE_PATH).toBe('/workspace/node_modules');
    expect(clean.PYTHONUTF8).toBe('1');
    for (const k of SCRUBBED_PROVIDER_ENV_KEYS) {
      expect(clean[k]).toBeUndefined();
    }
    // Original object is not mutated
    expect(raw.ANTHROPIC_API_KEY).toBe('sk-ant-test');
  });

  it('preserves keys when explicitly opted in', () => {
    const clean = sanitizeShellEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' }, { allowProviderKeys: true });
    expect(clean.ANTHROPIC_API_KEY).toBe('sk-ant-test');
  });
});
