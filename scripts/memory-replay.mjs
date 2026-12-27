#!/usr/bin/env node
/**
 * Replays the first message of real chats through two versions of memory
 * retrieval and compares what each would have added to the prompt.
 *
 *   node scripts/memory-replay.mjs --db <agnt.db> [--before <git ref>] [--since YYYY-MM-DD]
 *
 * The database is opened read-only and only totals are printed, never message
 * or memory text. Each chat sees only the memories that existed when it began.
 *
 * "Used" counts memories a chat later reported using (record_memory_use) that
 * already existed when it began: the share found is recall on real work.
 */
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: options } = parseArgs({ options: {
  db: { type: 'string' },
  before: { type: 'string', default: 'main' },
  since: { type: 'string', default: '1970-01-01' },
} });
if (!options.db) throw new Error('--db is required');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'backend/src/models/AgentMemoryModel.js';
const LIMIT = 5;
const clockText = (value) => String(value).slice(0, 19).replace('T', ' ');

const database = new DatabaseSync(options.db, { readOnly: true });
const query = (sql, ...params) => database.prepare(sql).all(...params);

// The view stands in for the table: it hides memories newer than the chat being
// replayed and supplies columns a database from before the migration lacks.
const columns = new Set(query('PRAGMA table_info(agent_memory)').map((column) => column.name));
const missing = ['superseded_by', 'superseded_at'].filter((column) => !columns.has(column)).map((column) => `, NULL AS ${column}`).join('');
database.exec('CREATE TEMP TABLE replay_clock (now TEXT)');
database.exec("INSERT INTO temp.replay_clock VALUES ('')");
database.exec(`CREATE TEMP VIEW agent_memory AS SELECT *${missing} FROM main.agent_memory
  WHERE replace(substr(created_at, 1, 19), 'T', ' ') < (SELECT now FROM temp.replay_clock)`);
const setClock = database.prepare('UPDATE temp.replay_clock SET now = ?');

globalThis.__memoryReplayDb = {
  all(sql, params, done) {
    let rows;
    try { rows = query(sql, ...params); } catch (error) { done(error); return; }
    done(null, rows);
  },
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-replay-'));
async function loadModel(source, name) {
  const modelDir = path.dirname(path.join(repoRoot, MODEL));
  const runnable = source
    .replace(/import db from '[^']+';/, 'const db = globalThis.__memoryReplayDb;')
    .replace(/from '(\.[^']+)'/g, (_, relative) => `from '${pathToFileURL(path.resolve(modelDir, relative)).href}'`);
  const file = path.join(scratch, name);
  fs.writeFileSync(file, runnable);
  return (await import(pathToFileURL(file).href)).default;
}

const isUserType = (row) => ['fact', 'preference', 'correction', 'decision'].includes(row.memory_type);
const isMachineNote = (row) => ['workflow_insight', 'tool_insight', 'pattern', 'prompt_guidance'].includes(row.memory_type) && !row.id.startsWith('lesson-');
const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : 'n/a');

try {
  const versions = {
    before: await loadModel(execFileSync('git', ['show', `${options.before}:${MODEL}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1e7 }), 'before.mjs'),
    after: await loadModel(fs.readFileSync(path.join(repoRoot, MODEL), 'utf8'), 'after.mjs'),
  };
  const chats = query(`SELECT conversation_id AS id, user_id AS userId, initial_prompt AS prompt, MIN(start_time) AS startedAt
    FROM agent_executions WHERE agent_name = 'Orchestrator' AND parent_execution_id IS NULL AND length(initial_prompt) > 0
    GROUP BY conversation_id HAVING startedAt >= ? ORDER BY startedAt`, options.since);
  const used = new Map();
  for (const row of query(`SELECT e.conversation_id AS chat, json_extract(CASE WHEN json_valid(t.input) THEN t.input END, '$.memory_id') AS memory
    FROM agent_tool_executions t JOIN agent_executions e ON e.id = t.execution_id
    WHERE t.tool_name = 'record_memory_use' AND t.status = 'completed'`)) {
    if (row.memory) used.set(row.chat, (used.get(row.chat) ?? new Set()).add(row.memory));
  }
  const existed = database.prepare('SELECT 1 FROM agent_memory WHERE id = ?');

  const report = {};
  for (const [name, Model] of Object.entries(versions)) {
    const totals = { chatsWithMemory: 0, injected: 0, user: 0, machine: 0, usedKnown: 0, usedFound: 0 };
    const times = [];
    for (const chat of chats) {
      setClock.run(clockText(chat.startedAt));
      const started = performance.now();
      const rows = await Model.searchRelevant({ userId: chat.userId, agentId: 'orchestrator', query: chat.prompt, limit: LIMIT, promptInjection: true });
      times.push(performance.now() - started);
      if (rows.length) totals.chatsWithMemory++;
      totals.injected += rows.length;
      totals.user += rows.filter(isUserType).length;
      totals.machine += rows.filter(isMachineNote).length;
      const ids = new Set(rows.map((row) => row.id));
      for (const memory of used.get(chat.id) ?? []) {
        if (!existed.get(memory)) continue;
        totals.usedKnown++;
        if (ids.has(memory)) totals.usedFound++;
      }
    }
    times.sort((a, b) => a - b);
    report[name] = {
      'chats replayed': chats.length,
      'chats given a memory': percent(totals.chatsWithMemory, chats.length),
      'memories per chat': (totals.injected / Math.max(1, chats.length)).toFixed(2),
      'user memories among them': percent(totals.user, totals.injected),
      'machine notes among them': percent(totals.machine, totals.injected),
      'used memories found': `${totals.usedFound}/${totals.usedKnown}`,
      'median ms': times[Math.floor(times.length / 2)]?.toFixed(0),
      'p95 ms': times[Math.floor(times.length * 0.95)]?.toFixed(0),
    };
  }
  console.table(report);
} finally {
  database.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
