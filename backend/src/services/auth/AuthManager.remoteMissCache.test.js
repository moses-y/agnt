import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import ENV_KEY_MAP from './envKeyMap.js';

const USER = 'desktop-user-1';
const h = vi.hoisted(() => ({
  calls: [],
  responder: null,
  connected: [],
  sessions: { 'desktop-user-1': 'desktop-session-token' },
}));

vi.mock('axios', () => ({
  default: {
    get: vi.fn(async (url, options = {}) => {
      h.calls.push({ url, params: options.params, headers: options.headers });
      if (url.endsWith('/auth/connected')) {
        return { data: h.connected };
      }
      if (url.endsWith('/auth/valid-token')) {
        return h.responder(options.params?.providerId, options);
      }
      throw new Error(`unexpected url: ${url}`);
    }),
  },
}));

vi.mock('../../models/UserModel.js', () => ({
  default: { getPreferences: async () => ({ global: {} }) },
}));
vi.mock('../../models/database/index.js', () => ({
  default: {
    all: (_sql, _params, cb) => cb(null, []),
    get: (_sql, _params, cb) => cb(null, undefined),
    run: (_sql, _params, cb) => cb && cb(null),
  },
}));
vi.mock('../ai/sessionDiscovery.js', () => ({
  discoverSessions: () => ({ sessions: [], connected: [], adoptable: [] }),
}));
vi.mock('../../routes/Middleware.js', () => ({ getUserTokenFromSession: () => null }));
vi.mock('./sessionTokenCache.js', () => ({
  getSessionToken: (id) => h.sessions[id] || null,
  rejectSessionToken: () => null,
  authHeader: (id) => (h.sessions[id] ? { Authorization: `Bearer ${h.sessions[id]}` } : {}),
}));
vi.mock('./localProviderAccess.js', () => ({ isLocalProviderDisconnected: async () => false }));
vi.mock('./connectionLimit.js', () => ({ assertCanConnect: async () => {} }));

let AuthManager;

beforeEach(async () => {
  vi.resetModules();
  for (const name of Object.values(ENV_KEY_MAP)) vi.stubEnv(name, '');
  vi.stubEnv('REMOTE_URL', 'https://api.example');
  vi.stubEnv('AGNT_TENANT_SLUG', '');
  vi.stubEnv('AGNT_TENANT_OWNER', '');
  h.calls = [];
  h.connected = [];
  h.responder = async () => {
    throw Object.assign(new Error('not found'), { response: { status: 404 } });
  };
  AuthManager = (await import('./AuthManager.js')).default;
  AuthManager.clearRemoteMissCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('AuthManager remote valid-token miss caching and deduplication', () => {
  it('caches a remote 404 within TTL so repeat lookups do not hit the network', async () => {
    expect(await AuthManager.getValidAccessToken(USER, 'groq')).toBeNull();
    expect(await AuthManager.getValidAccessToken(USER, 'groq')).toBeNull();
    expect(await AuthManager.getValidAccessToken(USER, 'groq')).toBeNull();

    const remoteCalls = h.calls.filter((c) => c.url.endsWith('/auth/valid-token'));
    expect(remoteCalls).toHaveLength(1);
  });

  it('coalesces concurrent remote lookups for the same user and provider into one request', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.responder = async () => {
      await gate;
      throw Object.assign(new Error('not found'), { response: { status: 404 } });
    };

    const pending = Promise.all([
      AuthManager.getValidAccessToken(USER, 'anthropic'),
      AuthManager.getValidAccessToken(USER, 'anthropic'),
      AuthManager.getValidAccessToken(USER, 'anthropic'),
    ]);
    release();
    expect(await pending).toEqual([null, null, null]);

    const remoteCalls = h.calls.filter((c) => c.url.endsWith('/auth/valid-token'));
    expect(remoteCalls).toHaveLength(1);
  });

  it('re-checks remote after the miss TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

    expect(await AuthManager.getValidAccessToken(USER, 'deepseek')).toBeNull();
    vi.advanceTimersByTime(AuthManager.remoteMissTtlMs + 100);

    h.responder = async () => ({ data: { access_token: 'sk-deepseek-live' } });
    expect(await AuthManager.getValidAccessToken(USER, 'deepseek')).toBe('sk-deepseek-live');

    const remoteCalls = h.calls.filter((c) => c.url.endsWith('/auth/valid-token'));
    expect(remoteCalls).toHaveLength(2);
  });

  it('does not negatively cache 500 or network errors', async () => {
    h.responder = async () => {
      throw Object.assign(new Error('server error'), { response: { status: 500 } });
    };
    expect(await AuthManager.getValidAccessToken(USER, 'openai')).toBeNull();

    h.responder = async () => ({ data: { access_token: 'sk-openai-recovered' } });
    expect(await AuthManager.getValidAccessToken(USER, 'openai')).toBe('sk-openai-recovered');

    const remoteCalls = h.calls.filter((c) => c.url.endsWith('/auth/valid-token'));
    expect(remoteCalls).toHaveLength(2);
  });

  it('skips remote valid-token lookups for providers absent from a fresh connected snapshot', async () => {
    h.connected = ['openai'];
    h.responder = async (pid) => {
      if (pid === 'openai') return { data: { access_token: 'sk-openai-remote' } };
      throw Object.assign(new Error('not found'), { response: { status: 404 } });
    };

    await AuthManager.getConnectedApps(USER, 'desktop-session-token');
    expect(await AuthManager.getValidAccessToken(USER, 'cerebras')).toBeNull();
    expect(await AuthManager.getValidAccessToken(USER, 'deepseek')).toBeNull();
    expect(await AuthManager.getValidAccessToken(USER, 'openai')).toBe('sk-openai-remote');

    const validTokenCalls = h.calls.filter((c) => c.url.endsWith('/auth/valid-token'));
    expect(validTokenCalls).toHaveLength(1);
    expect(validTokenCalls[0].params.providerId).toBe('openai');
  });

  it('clears cached remote state when _remoteConnected updates or _saveApiKey succeeds', async () => {
    expect(await AuthManager.getValidAccessToken(USER, 'gemini')).toBeNull();
    expect(h.calls.filter((c) => c.url.endsWith('/auth/valid-token'))).toHaveLength(1);

    h.connected = ['gemini'];
    await AuthManager.getConnectedApps(USER, 'desktop-session-token');

    h.responder = async (pid) => {
      if (pid === 'gemini') return { data: { access_token: 'sk-gemini-new' } };
      throw Object.assign(new Error('not found'), { response: { status: 404 } });
    };
    expect(await AuthManager.getValidAccessToken(USER, 'gemini')).toBe('sk-gemini-new');
    expect(h.calls.filter((c) => c.url.endsWith('/auth/valid-token'))).toHaveLength(2);

    expect(await AuthManager.getValidAccessToken(USER, 'kimi')).toBeNull();
    await AuthManager._saveApiKey(USER, 'kimi', 'sk-kimi-local');
    h.responder = async () => ({ data: { access_token: 'sk-kimi-remote' } });
    expect(await AuthManager.getValidAccessToken(USER, 'kimi')).toBe('sk-kimi-remote');
  });
});
