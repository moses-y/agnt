/**
 * The tool server a Claude Code session uses to reach AGNT's tools.
 *
 * One loopback HTTP server for the whole backend; each session gets its own
 * address and its own tool list. A tool call is handed to the session, which
 * answers it when AGNT's agent loop has run the tool, so a call can stay open
 * for as long as the tool (or an approval) takes.
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

let listening = null;
const sessions = new Map();

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request too large'), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

function serverFor(session, signal) {
  const server = new Server({ name: 'agnt', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: session.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {}, _meta: meta = {} } = request.params;
    return session.callTool(name, args, meta, signal);
  });
  return server;
}

function enforceConnectionClose(res) {
  res.shouldKeepAlive = false;
  res.setHeader('Connection', 'close');
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (statusCode, reasonOrHeaders, maybeHeaders) => {
    const headers = typeof reasonOrHeaders === 'object' && reasonOrHeaders !== null
      ? reasonOrHeaders
      : maybeHeaders;
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'connection') delete headers[key];
      }
      headers.Connection = 'close';
    }
    return maybeHeaders !== undefined
      ? writeHead(statusCode, reasonOrHeaders, headers)
      : (typeof reasonOrHeaders === 'object' && reasonOrHeaders !== null
        ? writeHead(statusCode, headers)
        : writeHead(statusCode, reasonOrHeaders));
  };
}

async function handle(req, res) {
  // Closing each loopback response prevents HTTP/1.1 keep-alive pooling races
  // where a client reuses a socket right as Node's 5s keepAliveTimeout closes it.
  enforceConnectionClose(res);
  const match = /^\/mcp\/([0-9a-f]{48})$/.exec(req.url || '');
  const session = match && sessions.get(match[1]);
  if (!session) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
  let body;
  try { body = await readBody(req); } catch (error) { res.writeHead(error.status || 400).end(); return; }
  const requestAbort = new AbortController();
  const server = serverFor(session, requestAbort.signal);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    if (!res.writableEnded) requestAbort.abort();
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

function ensureListening() {
  if (!listening) {
    listening = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
          console.error('[cliRuntime] tool server request failed:', error?.message || error);
          if (!res.headersSent) res.writeHead(500).end();
        });
      });
      server.requestTimeout = 0;
      server.keepAliveTimeout = 10 * 60 * 1000;
      server.headersTimeout = 10 * 60 * 1000 + 5_000;
      server.on('error', (error) => { listening = null; reject(error); });
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        resolve(server);
      });
    });
  }
  return listening;
}

/**
 * Gives `session` its own address on the tool server.
 * `session` provides listTools() and callTool(name, args, meta).
 */
export async function registerToolSession(session) {
  const server = await ensureListening();
  const id = randomBytes(24).toString('hex');
  sessions.set(id, session);
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp/${id}`,
    unregister: () => { sessions.delete(id); },
  };
}

export const toolSessionCount = () => sessions.size;
