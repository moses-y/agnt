import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';

const modelMocks = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
};

vi.mock('./Middleware.js', () => ({
  authenticateToken: (req, _res, next) => {
    req.user = { userId: req.headers['x-test-user'] || 'u1' };
    next();
  },
}));

vi.mock('../utils/authGuard.js', () => ({
  requireAuth: () => (req, _res, next) => {
    req.user = { userId: 'u1' };
    next();
  },
}));

vi.mock('../services/MemorySearchService.js', () => ({
  default: { search: vi.fn(async () => []) },
}));

vi.mock('../services/DataExportService.js', () => ({
  default: {},
}));

vi.mock('../models/UserProfileMemoryModel.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      list: (...a) => modelMocks.list(...a),
      create: (...a) => modelMocks.create(...a),
      update: (...a) => modelMocks.update(...a),
      remove: (...a) => modelMocks.remove(...a),
    },
  };
});

import MemoryRoutes from './MemoryRoutes.js';

function startServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/memory', MemoryRoutes);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

describe('MemoryRoutes /api/memory/profile', () => {
  let server;
  let base;

  beforeEach(async () => {
    Object.values(modelMocks).forEach((fn) => fn.mockReset());
    ({ server, base } = await startServer());
    return () => new Promise((resolve) => server.close(() => resolve()));
  });

  it('GET /profile returns active items and prompt preview', async () => {
    modelMocks.list.mockResolvedValueOnce([
      { id: 'prof-1', kind: 'rule', category: 'rule', content: 'Size work in LOC.', status: 'active' },
    ]);
    const res = await fetch(`${base}/api/memory/profile`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.items).toHaveLength(1);
    expect(body.promptPreview).toContain('Size work in LOC.');
    expect(body.promptChars).toBe(body.promptPreview.length);
  });

  it('POST /profile creates an entry and surfaces validation errors as 400', async () => {
    modelMocks.create.mockResolvedValueOnce({
      item: { id: 'prof-2', kind: 'fact', category: 'account', content: 'Primary email.' },
      supersededId: 'prof-1',
      deduplicated: false,
    });
    const ok = await fetch(`${base}/api/memory/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'fact', category: 'account', slotKey: 'fact:email', content: 'Primary email.' }),
    });
    expect(ok.status).toBe(201);
    const okBody = await ok.json();
    expect(okBody.supersededId).toBe('prof-1');

    const badErr = new Error('Profile item content is required.');
    badErr.status = 400;
    modelMocks.create.mockRejectedValueOnce(badErr);
    const bad = await fetch(`${base}/api/memory/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'rule', content: '' }),
    });
    expect(bad.status).toBe(400);
  });

  it('PUT and DELETE /profile/:id return 404 when missing and 200 when present', async () => {
    modelMocks.update.mockResolvedValueOnce(null);
    const putMissing = await fetch(`${base}/api/memory/profile/missing`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Updated' }),
    });
    expect(putMissing.status).toBe(404);

    modelMocks.update.mockResolvedValueOnce({ id: 'prof-1', content: 'Updated' });
    const putOk = await fetch(`${base}/api/memory/profile/prof-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Updated' }),
    });
    expect(putOk.status).toBe(200);

    modelMocks.remove.mockResolvedValueOnce(false);
    const delMissing = await fetch(`${base}/api/memory/profile/missing`, { method: 'DELETE' });
    expect(delMissing.status).toBe(404);

    modelMocks.remove.mockResolvedValueOnce(true);
    const delOk = await fetch(`${base}/api/memory/profile/prof-1`, { method: 'DELETE' });
    expect(delOk.status).toBe(200);
  });
});
