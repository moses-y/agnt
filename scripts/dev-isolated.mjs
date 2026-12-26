#!/usr/bin/env node
/**
 * Start backend/server.js on an isolated free port and temporary data
 * directory so local testing never stops or collides with the running AGNT app.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const port = Number(process.env.PORT) || await findFreePort();
const dataDir = process.env.AGNT_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-isolated-dev-'));
const cleanupOnExit = !process.env.AGNT_DATA_DIR;

console.log(`[dev:isolated] starting backend on http://127.0.0.1:${port} (AGNT_DATA_DIR=${dataDir})`);

const child = spawn(process.execPath, ['backend/server.js'], {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: {
    ...process.env,
    PORT: String(port),
    AGNT_DATA_DIR: dataDir,
    AGNT_ISOLATED_DEV: '1',
  },
});

const cleanup = () => {
  if (cleanupOnExit) {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
};

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch { /* ignore */ }
  });
}

child.on('exit', (code) => {
  cleanup();
  process.exit(code ?? 0);
});
