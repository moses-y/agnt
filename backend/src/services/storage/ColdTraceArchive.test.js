import { describe, it, expect, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  archiveColdTraces,
  getArchivedTrace,
  getArchivePath,
  getColdTraceArchiveStats,
  listArchivedExecutions,
  restoreColdTraces,
  searchArchivedExecutions,
} from './ColdTraceArchive.js';

const opened = [];
const exec = (db, sql) => new Promise((res, rej) => db.exec(sql, (err) => (err ? rej(err) : res())));
const all = (db, sql, params = []) =>
  new Promise((res, rej) => db.all(sql, params, (err, rows) => (err ? rej(err) : res(rows || []))));
const run = (db, sql, params = []) =>
  new Promise((res, rej) => db.run(sql, params, function (err) { err ? rej(err) : res(this); }));

async function createFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-trace-archive-'));
  const file = path.join(dir, 'agnt.db');
  const db = new sqlite3.Database(file);
  opened.push({ db, dir });

  await exec(
    db,
    `
    PRAGMA journal_mode = WAL;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT);

    CREATE TABLE agent_executions (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      agent_name TEXT,
      user_id TEXT NOT NULL,
      conversation_id TEXT,
      status TEXT NOT NULL DEFAULT 'started',
      start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      end_time DATETIME,
      credits_used REAL DEFAULT 0,
      tool_calls_count INTEGER DEFAULT 0,
      initial_prompt TEXT,
      final_response TEXT,
      error TEXT,
      provider TEXT,
      model TEXT,
      FOREIGN KEY (agent_id) REFERENCES agents(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE agent_tool_executions (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_call_id TEXT,
      start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      end_time DATETIME,
      status TEXT NOT NULL DEFAULT 'started',
      input JSON,
      output JSON,
      error TEXT,
      FOREIGN KEY (execution_id) REFERENCES agent_executions(id)
    );

    CREATE TABLE workflow_executions (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      workflow_name TEXT,
      user_id TEXT NOT NULL,
      start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      end_time DATETIME,
      status TEXT NOT NULL,
      log TEXT,
      credits_used REAL DEFAULT 0,
      FOREIGN KEY (workflow_id) REFERENCES workflows(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE node_executions (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
      end_time DATETIME,
      status TEXT NOT NULL,
      input JSON,
      output JSON,
      error TEXT,
      FOREIGN KEY (execution_id) REFERENCES workflow_executions(id)
    );

    CREATE TABLE llm_calls (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      execution_id TEXT,
      origin TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cost_usd REAL,
      status TEXT NOT NULL DEFAULT 'ok',
      ts DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE VIRTUAL TABLE agent_executions_fts USING fts5(
      doc_id UNINDEXED,
      user_id UNINDEXED,
      agent_id UNINDEXED,
      conversation_id UNINDEXED,
      status UNINDEXED,
      start_time UNINDEXED,
      end_time UNINDEXED,
      provider UNINDEXED,
      model UNINDEXED,
      agent_name,
      initial_prompt,
      final_response,
      error,
      tokenize = 'porter unicode61'
    );

    CREATE TRIGGER agent_executions_ai AFTER INSERT ON agent_executions BEGIN
      INSERT INTO agent_executions_fts(doc_id, user_id, agent_id, conversation_id, status, start_time, end_time, provider, model, agent_name, initial_prompt, final_response, error)
      VALUES (new.id, new.user_id, new.agent_id, new.conversation_id, new.status, new.start_time, new.end_time, new.provider, new.model, new.agent_name, new.initial_prompt, new.final_response, new.error);
    END;

    CREATE TRIGGER agent_executions_ad AFTER DELETE ON agent_executions BEGIN
      DELETE FROM agent_executions_fts WHERE doc_id = old.id;
    END;

    INSERT INTO users(id, email) VALUES ('u1', 'nathan@example.com');
    INSERT INTO agents(id, name) VALUES ('a1', 'Annie');
    INSERT INTO workflows(id, name) VALUES ('w1', 'Daily Digest');
    `,
  );

  // Seed 2 old completed agent runs, 1 old active run (must NOT archive), 1 recent run (must NOT archive).
  const oldTs = '2026-06-01 10:00:00';
  const recentTs = '2026-12-20 10:00:00';

  await run(
    db,
    `INSERT INTO agent_executions(id, agent_id, agent_name, user_id, conversation_id, status, start_time, end_time, initial_prompt, final_response, provider, model)
     VALUES (?, 'a1', 'Annie', 'u1', 'c1', 'completed', ?, ?, 'Analyze quantum telescope telemetry', 'Telemetry looks nominal', 'google', 'gemini')`,
    ['exec_old_1', oldTs, oldTs],
  );
  await run(
    db,
    `INSERT INTO agent_tool_executions(id, execution_id, tool_name, tool_call_id, start_time, status, input, output)
     VALUES ('tc_old_1', 'exec_old_1', 'query_data', 'call_1', ?, 'completed', '{"q":"telescope"}', '{"ok":true,"rows":42}')`,
    [oldTs],
  );
  await run(
    db,
    `INSERT INTO agent_executions(id, agent_id, agent_name, user_id, conversation_id, status, start_time, initial_prompt, provider, model)
     VALUES ('exec_old_active', 'a1', 'Annie', 'u1', 'c2', 'running', ?, 'Long running job', 'google', 'gemini')`,
    [oldTs],
  );
  await run(
    db,
    `INSERT INTO agent_executions(id, agent_id, agent_name, user_id, conversation_id, status, start_time, end_time, initial_prompt, final_response, provider, model)
     VALUES ('exec_recent_1', 'a1', 'Annie', 'u1', 'c3', 'completed', ?, ?, 'Recent billing check', 'All paid', 'google', 'gemini')`,
    [recentTs, recentTs],
  );

  await run(
    db,
    `INSERT INTO workflow_executions(id, workflow_id, workflow_name, user_id, start_time, end_time, status, log)
     VALUES ('wf_old_1', 'w1', 'Daily Digest', 'u1', ?, ?, 'completed', 'ok')`,
    [oldTs, oldTs],
  );
  await run(
    db,
    `INSERT INTO node_executions(id, execution_id, node_id, start_time, status, input, output)
     VALUES ('node_old_1', 'wf_old_1', 'n1', ?, 'completed', '{"a":1}', '{"b":2}')`,
    [oldTs],
  );
  await run(
    db,
    `INSERT INTO workflow_executions(id, workflow_id, workflow_name, user_id, start_time, end_time, status, log)
     VALUES ('wf_recent_1', 'w1', 'Daily Digest', 'u1', ?, ?, 'completed', 'ok')`,
    [recentTs, recentTs],
  );

  await run(
    db,
    `INSERT INTO llm_calls(id, user_id, execution_id, origin, provider, model, input_tokens, output_tokens, ts)
     VALUES ('llm_old_1', 'u1', 'exec_old_1', 'chat', 'google', 'gemini', 100, 50, ?),
            ('llm_old_orphan', 'u1', NULL, 'workflow', 'google', 'gemini', 80, 20, ?),
            ('llm_recent_1', 'u1', 'exec_recent_1', 'chat', 'google', 'gemini', 120, 60, ?)`,
    [oldTs, oldTs, recentTs],
  );

  return { db, file, nowMs: Date.parse('2026-12-31T20:00:00Z') };
}

afterEach(async () => {
  for (const { db, dir } of opened.splice(0)) {
    await new Promise((r) => db.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ColdTraceArchive', { timeout: 30_000 }, () => {
  it('supports dry-run preview without modifying main DB or creating archive file', async () => {
    const { db, file, nowMs } = await createFixtureDb();
    const dry = await archiveColdTraces(file, { olderThanDays: 90, dryRun: true, nowMs });

    expect(dry.status).toBe('dry-run');
    expect(dry.eligible).toEqual({
      agent_executions: 1,
      agent_tool_executions: 1,
      workflow_executions: 1,
      node_executions: 1,
      llm_calls: 2,
    });
    expect(fs.existsSync(getArchivePath(file))).toBe(false);
    expect((await all(db, 'SELECT id FROM agent_executions')).length).toBe(3);
  });

  it('archives aged completed traces with verification, keeps active & recent traces hot, supports read-through search/trace, and restores 1-to-1', async () => {
    const { db, file, nowMs } = await createFixtureDb();

    const archived = await archiveColdTraces(file, { olderThanDays: 90, nowMs });
    expect(archived.status).toBe('complete');
    expect(archived.moved).toEqual({
      agent_executions: 1,
      agent_tool_executions: 1,
      workflow_executions: 1,
      node_executions: 1,
      llm_calls: 2,
    });
    expect(archived.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(getArchivePath(file))).toBe(true);

    // Hot DB keeps active + recent runs and removed old completed run + children.
    const hotExecIds = (await all(db, 'SELECT id FROM agent_executions ORDER BY id')).map((r) => r.id);
    expect(hotExecIds).toEqual(['exec_old_active', 'exec_recent_1']);
    expect((await all(db, 'SELECT id FROM agent_tool_executions')).length).toBe(0);
    expect((await all(db, 'SELECT id FROM workflow_executions')).map((r) => r.id)).toEqual(['wf_recent_1']);
    expect((await all(db, 'SELECT id FROM node_executions')).length).toBe(0);
    expect((await all(db, 'SELECT id FROM llm_calls')).map((r) => r.id)).toEqual(['llm_recent_1']);

    // Read-through FTS search, recent listing, and full trace inspection still find the archived run.
    const ftsHits = await searchArchivedExecutions({ dbPath: file, ftsQuery: 'telescope', userId: 'u1', limit: 10 });
    expect(ftsHits).toHaveLength(1);
    expect(ftsHits[0].id).toBe('exec_old_1');
    expect(ftsHits[0].meta.archived).toBe(true);

    const listed = await listArchivedExecutions({ dbPath: file, userId: 'u1', limit: 10 });
    expect(listed.map((r) => r.id)).toEqual(['exec_old_1']);

    const trace = await getArchivedTrace({ dbPath: file, executionId: 'exec_old_1', userId: 'u1' });
    expect(trace).not.toBeNull();
    expect(trace.archived).toBe(true);
    expect(trace.initial_prompt).toBe('Analyze quantum telescope telemetry');
    expect(trace.toolExecutions).toHaveLength(1);
    expect(trace.toolExecutions[0].input).toEqual({ q: 'telescope' });
    expect(trace.toolExecutions[0].output).toEqual({ ok: true, rows: 42 });

    // Stats reflect archived rows and zero remaining eligible rows.
    const stats = await getColdTraceArchiveStats(file, { olderThanDays: 90, nowMs });
    expect(stats.archiveExists).toBe(true);
    expect(stats.archivedTotal).toBe(6);
    expect(stats.eligibleTotal).toBe(0);
    expect(stats.lastRuns).toHaveLength(1);

    // Exact 1-to-1 restore brings every row back into main with identical IDs and re-indexed FTS.
    const restored = await restoreColdTraces(file);
    expect(restored.status).toBe('complete');
    expect(restored.restored).toEqual({
      agent_executions: 1,
      agent_tool_executions: 1,
      workflow_executions: 1,
      node_executions: 1,
      llm_calls: 2,
    });

    const restoredExecIds = (await all(db, 'SELECT id FROM agent_executions ORDER BY id')).map((r) => r.id);
    expect(restoredExecIds).toEqual(['exec_old_1', 'exec_old_active', 'exec_recent_1']);
    const restoredTool = (await all(db, 'SELECT * FROM agent_tool_executions WHERE id = ?', ['tc_old_1']))[0];
    expect(JSON.parse(restoredTool.output)).toEqual({ ok: true, rows: 42 });
    const mainFts = await all(db, `SELECT doc_id FROM agent_executions_fts WHERE agent_executions_fts MATCH 'telescope'`);
    expect(mainFts.map((r) => r.doc_id)).toEqual(['exec_old_1']);

    // Default restore keeps archive intact; removeFromArchive clears it cleanly.
    const statsAfterKeep = await getColdTraceArchiveStats(file, { olderThanDays: 90, nowMs });
    expect(statsAfterKeep.archivedTotal).toBe(6);

    const restoredAndCleared = await restoreColdTraces(file, { removeFromArchive: true });
    expect(restoredAndCleared.status).toBe('complete');
    const statsAfterClear = await getColdTraceArchiveStats(file, { olderThanDays: 90, nowMs });
    expect(statsAfterClear.archivedTotal).toBe(0);
  });
});
