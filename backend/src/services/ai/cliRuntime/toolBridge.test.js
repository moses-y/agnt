import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { registerToolSession } from './toolBridge.js';
import { ClaudeSession, sessionEnvironment } from './claudeSession.js';

function postRaw(url, body, headers = {}) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('Claude toolBridge and ClaudeSession reliability', () => {
  it('disables Claude Code 300s MCP idle timeout in sessionEnvironment', () => {
    const env = sessionEnvironment({ token: 'tok', configDir: '/tmp/cfg', base: {} });
    expect(env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe('0');
    expect(Number(env.MCP_TOOL_TIMEOUT)).toBeGreaterThanOrEqual(6 * 60 * 60 * 1000);
  });

  it('responds with Connection: close to prevent HTTP/1.1 keep-alive reuse races', async () => {
    const session = new ClaudeSession({
      binary: { command: 'node', args: [] },
      model: 'claude-opus-5-6',
      systemPrompt: '',
      token: 'tok',
      workDir: '/tmp',
      configDir: '/tmp',
    });
    const reg = await registerToolSession(session);
    try {
      const res = await postRaw(reg.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      expect(res.status).toBe(200);
      expect(res.headers.connection).toBe('close');
    } finally {
      reg.unregister();
    }
  });

  it('marks session desynced and cleans up parked call when HTTP client disconnects early', async () => {
    const session = new ClaudeSession({
      binary: { command: 'node', args: [] },
      model: 'claude-opus-5-6',
      systemPrompt: '',
      token: 'tok',
      workDir: '/tmp',
      configDir: '/tmp',
    });
    session.expectCalls([{ id: 'toolu_abort_1', alias: 'read_file' }]);
    const reg = await registerToolSession(session);
    try {
      const parsed = new URL(reg.url);
      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
      });
      req.on('error', () => {});
      req.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_file', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_abort_1' } },
      }));

      // Wait until the call is parked in session.parked
      const deadline = Date.now() + 3000;
      while (!session.parked.has('toolu_abort_1') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(session.parked.has('toolu_abort_1')).toBe(true);
      expect(session.desynced).toBe(false);

      // Simulate client timing out and destroying the socket before deliver()
      req.destroy();

      const abortDeadline = Date.now() + 3000;
      while (!session.desynced && Date.now() < abortDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(session.desynced).toBe(true);
      expect(session.parked.has('toolu_abort_1')).toBe(false);
    } finally {
      reg.unregister();
    }
  });

  it('keeps session.desynced false when deliver() completes normally', async () => {
    const session = new ClaudeSession({
      binary: { command: 'node', args: [] },
      model: 'claude-opus-5-6',
      systemPrompt: '',
      token: 'tok',
      workDir: '/tmp',
      configDir: '/tmp',
    });
    session.expectCalls([{ id: 'toolu_ok_1', alias: 'read_file' }]);
    const reg = await registerToolSession(session);
    try {
      const responsePromise = postRaw(reg.url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_file', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_ok_1' } },
      });

      const deadline = Date.now() + 3000;
      while (!session.parked.has('toolu_ok_1') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      session.deliver('toolu_ok_1', 'file contents');
      const res = await responsePromise;
      expect(res.status).toBe(200);
      expect(res.body).toContain('file contents');
      // Give the close event a tick to settle
      await new Promise((r) => setTimeout(r, 30));
      expect(session.desynced).toBe(false);
      expect(session.parked.size).toBe(0);
    } finally {
      reg.unregister();
    }
  });
});
