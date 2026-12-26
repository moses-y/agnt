import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { userAuthActions } from './userAuthActions.js';
import { SESSION } from '@/utils/sessionState.js';

vi.mock('axios');
vi.mock('@/tt.config.js', () => ({
  API_CONFIG: {
    BASE_URL: 'http://localhost:3333/api',
    REMOTE_URL: 'https://api.agnt.test',
  },
}));

describe('userAuthActions — Google sign-in code & saved origins', () => {
  const actions = userAuthActions;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exchanges a Google sign-in code, stores token and user, and verifies session', async () => {
    axios.post.mockResolvedValueOnce({
      data: {
        success: true,
        token: 'hdr.pay.sig',
        userId: 'u-1',
        name: 'Alice',
        email: 'alice@agnt.test',
        authMethod: 'google',
      },
    });
    const commit = vi.fn();
    const dispatch = vi.fn().mockResolvedValue(SESSION.VALID);
    const state = { lastAuthFailure: null };

    const res = await actions.exchangeGoogleSignInCode({ commit, dispatch, state }, '  code-123  ');
    expect(res).toEqual({ success: true });
    expect(axios.post).toHaveBeenCalledWith(
      'https://api.agnt.test/users/auth/google/exchange',
      { code: 'code-123' },
      { withCredentials: true },
    );
    expect(commit).toHaveBeenCalledWith('SET_TOKEN', 'hdr.pay.sig');
    expect(commit).toHaveBeenCalledWith('SET_USER', {
      id: 'u-1',
      name: 'Alice',
      email: 'alice@agnt.test',
      authMethod: 'google',
    });
    expect(dispatch).toHaveBeenCalledWith('verifySession');
  });

  it('returns an error when the sign-in code is blank or rejected', async () => {
    const commit = vi.fn();
    const dispatch = vi.fn();
    const blank = await actions.exchangeGoogleSignInCode({ commit, dispatch, state: {} }, '   ');
    expect(blank.success).toBe(false);
    expect(axios.post).not.toHaveBeenCalled();

    axios.post.mockRejectedValueOnce({ response: { data: { error: 'Invalid or expired sign-in code.' } } });
    const bad = await actions.exchangeGoogleSignInCode({ commit, dispatch, state: {} }, 'bad-code');
    expect(bad).toEqual({ success: false, error: 'Invalid or expired sign-in code.' });
  });

  it('lists, saves, and deletes saved redirect origins with bearer auth', async () => {
    axios.get.mockResolvedValueOnce({ data: { origins: [{ origin: 'https://box.tailnet.ts.net' }] } });
    axios.post.mockResolvedValueOnce({ data: { origin: 'https://box.tailnet.ts.net', origins: [{ origin: 'https://box.tailnet.ts.net' }] } });
    axios.delete.mockResolvedValueOnce({ data: { origins: [] } });

    const state = { token: 'jwt-1' };
    const listed = await actions.fetchRedirectOrigins({ state });
    expect(listed).toEqual({ success: true, origins: [{ origin: 'https://box.tailnet.ts.net' }] });

    const saved = await actions.saveRedirectOrigin({ state }, 'https://box.tailnet.ts.net');
    expect(saved.success).toBe(true);
    expect(axios.post).toHaveBeenCalledWith(
      'https://api.agnt.test/users/redirect-origins',
      { origin: 'https://box.tailnet.ts.net' },
      { headers: { Authorization: 'Bearer jwt-1' } },
    );

    const removed = await actions.deleteRedirectOrigin({ state }, 'https://box.tailnet.ts.net');
    expect(removed).toEqual({ success: true, origins: [] });
    expect(axios.delete).toHaveBeenCalledWith('https://api.agnt.test/users/redirect-origins', {
      headers: { Authorization: 'Bearer jwt-1' },
      data: { origin: 'https://box.tailnet.ts.net' },
    });
  });
});
