/**
 * ColdTraceArchive — lossless, reversible archiving for aged execution telemetry.
 *
 * Moves completed trace rows older than a configurable cutoff from `agnt.db`
 * into a companion `archive-traces.db` in the same data directory, preserving
 * exact schemas, primary keys, timestamps, and an FTS5 index so `recall` and
 * `get_trace` continue to search and inspect archived history transparently.
 *
 * Safety guarantees:
 *  - Operates on its own sqlite3 connection with `temp_store = FILE`.
 *  - Never archives in-progress (`started`, `running`, `queued`) runs.
 *  - Verifies exact row counts AND SHA-256 content digests between source and
 *    archive before deleting a single row from `main`.
 *  - Every archived row can be restored 1-to-1 back into `agnt.db` with
 *    identical IDs and automatic FTS re-indexing.
 *  - Single-flight per process.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';
import { databaseSpaceStats, reclaimFreePages } from './freePages.js';
import { compactDatabase } from './databaseCompaction.js';

export const ARCHIVE_FILENAME = 'archive-traces.db';
export const DEFAULT_OLDER_THAN_DAYS = 90;
const DEFAULT_BATCH_SIZE = 500;
const ACTIVE_STATUSES = ['started', 'running', 'queued'];

export const TRACE_TABLES = Object.freeze([
  'agent_executions',
  'agent_tool_executions',
  'workflow_executions',
  'node_executions',
  'llm_calls',
]);

const openDb = (Database, file, mode = sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE) =>
  new Promise((resolve, reject) => {
    const db = new Database(file, mode, (err) => (err ? reject(err) : resolve(db)));
  });

const closeDb = (db) =>
  new Promise((resolve) => {
    if (!db) return resolve();
    db.close(() => resolve());
  });

const dbAll = (db, sql, params = []) =>
  new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });

const dbGet = (db, sql, params = []) =>
  new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
  });

const dbRun = (db, sql, params = []) =>
  new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      err ? reject(err) : resolve(this);
    });
  });

const dbExec = (db, sql) =>
  new Promise((resolve, reject) => {
    db.exec(sql, (err) => (err ? reject(err) : resolve()));
  });

export function getArchivePath(dbPath) {
  return path.join(path.dirname(dbPath), ARCHIVE_FILENAME);
}

/** ISO cutoff string formatted for SQLite DATETIME comparisons (YYYY-MM-DD HH:MM:SS). */
export function computeCutoffIso(olderThanDays, nowMs = Date.now()) {
  const days = Math.max(1, Math.floor(Number(olderThanDays) || DEFAULT_OLDER_THAN_DAYS));
  const cutoff = new Date(nowMs - days * 86_400_000);
  return cutoff.toISOString().replace('T', ' ').slice(0, 19);
}

/** Strip cross-table FOREIGN KEY clauses targeting parent tables outside the archive DB. */
function stripExternalForeignKeys(createSql) {
  return createSql
    .replace(/,\s*FOREIGN\s+KEY\s*\([^)]*\)\s*REFERENCES\s+["'`]?(?!agent_executions|workflow_executions)[a-zA-Z0-9_]+["'`]?\s*\([^)]*\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))*/gi, '')
    .replace(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i, 'CREATE TABLE IF NOT EXISTS ');
}

async function listExistingTables(db, schema = 'main') {
  const rows = await dbAll(db, `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'table'`);
  const map = new Map();
  for (const r of rows) map.set(r.name, r.sql || '');
  return map;
}

async function listColumns(db, schema, table) {
  const rows = await dbAll(db, `PRAGMA ${schema}.table_info("${table}")`);
  return rows.map((r) => r.name);
}

/** Ensure archive-traces.db has matching schemas for all trace tables + FTS5 + ledger. */
async function ensureArchiveSchema(mainDb, archiveDb) {
  const mainTables = await listExistingTables(mainDb, 'main');
  await dbExec(archiveDb, 'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = FILE;');

  for (const table of TRACE_TABLES) {
    const ddl = mainTables.get(table);
    if (!ddl) continue;
    await dbExec(archiveDb, stripExternalForeignKeys(ddl));
  }

  // Helpful indexes for fast lookup, date filtering, and restore.
  const archTables = await listExistingTables(archiveDb, 'main');
  if (archTables.has('agent_executions')) {
    await dbExec(archiveDb, `
      CREATE INDEX IF NOT EXISTS idx_arch_ae_user_start ON agent_executions(user_id, start_time);
      CREATE INDEX IF NOT EXISTS idx_arch_ae_conv ON agent_executions(conversation_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS agent_executions_fts USING fts5(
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
      CREATE TRIGGER IF NOT EXISTS arch_ae_ai AFTER INSERT ON agent_executions BEGIN
        INSERT INTO agent_executions_fts(
          doc_id, user_id, agent_id, conversation_id, status, start_time, end_time,
          provider, model, agent_name, initial_prompt, final_response, error
        ) VALUES (
          new.id, new.user_id, new.agent_id, new.conversation_id, new.status, new.start_time,
          new.end_time, new.provider, new.model, new.agent_name, new.initial_prompt,
          new.final_response, new.error
        );
      END;
      CREATE TRIGGER IF NOT EXISTS arch_ae_ad AFTER DELETE ON agent_executions BEGIN
        DELETE FROM agent_executions_fts WHERE doc_id = old.id;
      END;
    `);
  }
  if (archTables.has('agent_tool_executions')) {
    await dbExec(archiveDb, 'CREATE INDEX IF NOT EXISTS idx_arch_ate_exec ON agent_tool_executions(execution_id);');
  }
  if (archTables.has('workflow_executions')) {
    await dbExec(archiveDb, 'CREATE INDEX IF NOT EXISTS idx_arch_we_user_start ON workflow_executions(user_id, start_time);');
  }
  if (archTables.has('node_executions')) {
    await dbExec(archiveDb, 'CREATE INDEX IF NOT EXISTS idx_arch_ne_exec ON node_executions(execution_id);');
  }
  if (archTables.has('llm_calls')) {
    await dbExec(archiveDb, `
      CREATE INDEX IF NOT EXISTS idx_arch_llm_ts ON llm_calls(ts);
      CREATE INDEX IF NOT EXISTS idx_arch_llm_exec ON llm_calls(execution_id);
    `);
  }

  await dbExec(archiveDb, `
    CREATE TABLE IF NOT EXISTS archive_runs (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      cutoff_iso TEXT,
      counts_json TEXT NOT NULL,
      checksum TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

/** Compute deterministic count + SHA-256 digest of rows identified by `ids` in `schema.table`. */
async function fingerprintRows(db, schema, table, cols, ids) {
  if (!ids.length) return { count: 0, digest: 'empty' };
  const hash = crypto.createHash('sha256');
  const colExpr = cols.map((c) => `"${c}"`).join(', ');
  let total = 0;

  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const rows = await dbAll(
      db,
      `SELECT ${colExpr} FROM ${schema}."${table}" WHERE id IN (${ph}) ORDER BY id ASC`,
      chunk,
    );
    total += rows.length;
    for (const row of rows) {
      for (const c of cols) {
        const v = row[c];
        hash.update(v === null || v === undefined ? '\0' : String(v));
        hash.update('\x1f');
      }
      hash.update('\x1e');
    }
  }
  return { count: total, digest: hash.digest('hex') };
}

/** Copy verified rows by ID from `srcSchema.table` into `dstSchema.table`, returning verified fingerprint. */
async function copyAndVerifyByIds(db, srcSchema, dstSchema, table, ids) {
  if (!ids.length) return { copied: 0, digest: 'empty' };
  const srcCols = await listColumns(db, srcSchema, table);
  const dstCols = new Set(await listColumns(db, dstSchema, table));
  const shared = srcCols.filter((c) => dstCols.has(c));
  const colList = shared.map((c) => `"${c}"`).join(', ');

  const srcFp = await fingerprintRows(db, srcSchema, table, shared, ids);
  if (srcFp.count !== ids.length) {
    throw new Error(`Source count mismatch for ${table}: expected ${ids.length}, found ${srcFp.count}`);
  }

  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    await dbRun(
      db,
      `INSERT OR IGNORE INTO ${dstSchema}."${table}" (${colList})
       SELECT ${colList} FROM ${srcSchema}."${table}" WHERE id IN (${ph})`,
      chunk,
    );
  }

  const dstFp = await fingerprintRows(db, dstSchema, table, shared, ids);
  if (dstFp.count !== srcFp.count || dstFp.digest !== srcFp.digest) {
    throw new Error(
      `Verification mismatch for ${table}: src(${srcFp.count}, ${srcFp.digest.slice(0, 12)}) !== dst(${dstFp.count}, ${dstFp.digest.slice(0, 12)})`,
    );
  }
  return { copied: dstFp.count, digest: dstFp.digest };
}

async function deleteByIds(db, schema, table, ids) {
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    await dbRun(db, `DELETE FROM ${schema}."${table}" WHERE id IN (${ph})`, chunk);
  }
}

function zeroCounts() {
  return {
    agent_executions: 0,
    agent_tool_executions: 0,
    workflow_executions: 0,
    node_executions: 0,
    llm_calls: 0,
  };
}

let activeJob = null;
let activeAction = null;
let lastReport = null;

export function getColdTraceArchiveState() {
  return {
    running: activeJob !== null,
    action: activeAction,
    last: lastReport,
  };
}

/** Fast status + eligible counts preview without modifying any database. */
export async function getColdTraceArchiveStats(
  dbPath,
  { olderThanDays = DEFAULT_OLDER_THAN_DAYS, Database = sqlite3.Database, nowMs = Date.now() } = {},
) {
  const archivePath = getArchivePath(dbPath);
  const cutoffIso = computeCutoffIso(olderThanDays, nowMs);
  const eligible = zeroCounts();
  const archived = zeroCounts();

  const mainDb = await openDb(Database, dbPath, sqlite3.OPEN_READONLY);
  try {
    const tables = await listExistingTables(mainDb, 'main');
    const activePh = ACTIVE_STATUSES.map(() => '?').join(',');

    if (tables.has('agent_executions')) {
      const r = await dbGet(
        mainDb,
        `SELECT COUNT(*) AS n FROM agent_executions WHERE start_time < ? AND status NOT IN (${activePh})`,
        [cutoffIso, ...ACTIVE_STATUSES],
      );
      eligible.agent_executions = Number(r?.n || 0);
      if (tables.has('agent_tool_executions') && eligible.agent_executions > 0) {
        const tc = await dbGet(
          mainDb,
          `SELECT COUNT(*) AS n FROM agent_tool_executions
           WHERE execution_id IN (SELECT id FROM agent_executions WHERE start_time < ? AND status NOT IN (${activePh}))`,
          [cutoffIso, ...ACTIVE_STATUSES],
        );
        eligible.agent_tool_executions = Number(tc?.n || 0);
      }
    }

    if (tables.has('workflow_executions')) {
      const r = await dbGet(
        mainDb,
        `SELECT COUNT(*) AS n FROM workflow_executions WHERE start_time < ? AND status NOT IN (${activePh})`,
        [cutoffIso, ...ACTIVE_STATUSES],
      );
      eligible.workflow_executions = Number(r?.n || 0);
      if (tables.has('node_executions') && eligible.workflow_executions > 0) {
        const ne = await dbGet(
          mainDb,
          `SELECT COUNT(*) AS n FROM node_executions
           WHERE execution_id IN (SELECT id FROM workflow_executions WHERE start_time < ? AND status NOT IN (${activePh}))`,
          [cutoffIso, ...ACTIVE_STATUSES],
        );
        eligible.node_executions = Number(ne?.n || 0);
      }
    }

    if (tables.has('llm_calls')) {
      const r = await dbGet(mainDb, `SELECT COUNT(*) AS n FROM llm_calls WHERE ts < ?`, [cutoffIso]);
      eligible.llm_calls = Number(r?.n || 0);
    }
  } finally {
    await closeDb(mainDb);
  }

  let archiveExists = false;
  let archiveBytes = 0;
  let lastRuns = [];
  if (fs.existsSync(archivePath)) {
    archiveExists = true;
    try {
      archiveBytes = fs.statSync(archivePath).size;
      const archDb = await openDb(Database, archivePath, sqlite3.OPEN_READONLY);
      try {
        const tables = await listExistingTables(archDb, 'main');
        for (const t of TRACE_TABLES) {
          if (!tables.has(t)) continue;
          const r = await dbGet(archDb, `SELECT COUNT(*) AS n FROM "${t}"`);
          archived[t] = Number(r?.n || 0);
        }
        if (tables.has('archive_runs')) {
          lastRuns = await dbAll(archDb, 'SELECT id, action, cutoff_iso, counts_json, checksum, created_at FROM archive_runs ORDER BY rowid DESC LIMIT 5');
        }
      } finally {
        await closeDb(archDb);
      }
    } catch {
      // Keep stats resilient if archive file is momentarily inaccessible.
    }
  }

  const eligibleTotal = Object.values(eligible).reduce((a, b) => a + b, 0);
  const archivedTotal = Object.values(archived).reduce((a, b) => a + b, 0);

  return {
    archivePath,
    archiveExists,
    archiveBytes,
    olderThanDays: Math.max(1, Math.floor(Number(olderThanDays) || DEFAULT_OLDER_THAN_DAYS)),
    cutoffIso,
    eligible,
    eligibleTotal,
    archived,
    archivedTotal,
    lastRuns,
    state: getColdTraceArchiveState(),
  };
}

async function archiveAgentBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests) {
  if (!tables.has('agent_executions')) return;
  const activePh = ACTIVE_STATUSES.map(() => '?').join(',');
  for (;;) {
    const parents = await dbAll(
      mainDb,
      `SELECT id FROM main.agent_executions
       WHERE start_time < ? AND status NOT IN (${activePh})
       ORDER BY start_time ASC, id ASC LIMIT ?`,
      [cutoffIso, ...ACTIVE_STATUSES, safeBatch],
    );
    if (!parents.length) break;
    const parentIds = parents.map((r) => r.id);
    const ph = parentIds.map(() => '?').join(',');
    const toolIds = tables.has('agent_tool_executions')
      ? (await dbAll(mainDb, `SELECT id FROM main.agent_tool_executions WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];
    const linkedLlmIds = tables.has('llm_calls')
      ? (await dbAll(mainDb, `SELECT id FROM main.llm_calls WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];

    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const pRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'agent_executions', parentIds);
      const tRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'agent_tool_executions', toolIds);
      const lRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'llm_calls', linkedLlmIds);
      if (toolIds.length) await deleteByIds(mainDb, 'main', 'agent_tool_executions', toolIds);
      if (linkedLlmIds.length) await deleteByIds(mainDb, 'main', 'llm_calls', linkedLlmIds);
      await deleteByIds(mainDb, 'main', 'agent_executions', parentIds);
      await dbExec(mainDb, 'COMMIT');

      moved.agent_executions += pRes.copied;
      moved.agent_tool_executions += tRes.copied;
      moved.llm_calls += lRes.copied;
      batchDigests.push(pRes.digest, tRes.digest, lRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function archiveWorkflowBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests) {
  if (!tables.has('workflow_executions')) return;
  const activePh = ACTIVE_STATUSES.map(() => '?').join(',');
  for (;;) {
    const parents = await dbAll(
      mainDb,
      `SELECT id FROM main.workflow_executions
       WHERE start_time < ? AND status NOT IN (${activePh})
       ORDER BY start_time ASC, id ASC LIMIT ?`,
      [cutoffIso, ...ACTIVE_STATUSES, safeBatch],
    );
    if (!parents.length) break;
    const parentIds = parents.map((r) => r.id);
    const ph = parentIds.map(() => '?').join(',');
    const nodeIds = tables.has('node_executions')
      ? (await dbAll(mainDb, `SELECT id FROM main.node_executions WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];

    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const pRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'workflow_executions', parentIds);
      const nRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'node_executions', nodeIds);
      if (nodeIds.length) await deleteByIds(mainDb, 'main', 'node_executions', nodeIds);
      await deleteByIds(mainDb, 'main', 'workflow_executions', parentIds);
      await dbExec(mainDb, 'COMMIT');

      moved.workflow_executions += pRes.copied;
      moved.node_executions += nRes.copied;
      batchDigests.push(pRes.digest, nRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function archiveOrphanLlmBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests) {
  if (!tables.has('llm_calls')) return;
  for (;;) {
    const rows = await dbAll(
      mainDb,
      `SELECT id FROM main.llm_calls WHERE ts < ? ORDER BY ts ASC, id ASC LIMIT ?`,
      [cutoffIso, safeBatch],
    );
    if (!rows.length) break;
    const ids = rows.map((r) => r.id);

    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const lRes = await copyAndVerifyByIds(mainDb, 'main', 'archive', 'llm_calls', ids);
      await deleteByIds(mainDb, 'main', 'llm_calls', ids);
      await dbExec(mainDb, 'COMMIT');
      moved.llm_calls += lRes.copied;
      batchDigests.push(lRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function finishArchiveCompaction(mainDb, dbPath, Database) {
  const space = await databaseSpaceStats(mainDb);
  if (space.autoVacuum === 2) {
    await reclaimFreePages(mainDb, { maxPages: Math.max(1000, space.freePages) });
    await dbExec(mainDb, 'PRAGMA wal_checkpoint(TRUNCATE)');
    return { compaction: { status: 'incremental-reclaimed' }, after: await databaseSpaceStats(mainDb), closedMain: false };
  }
  await closeDb(mainDb);
  const compaction = await compactDatabase(dbPath, { Database });
  const afterDb = await openDb(Database, dbPath, sqlite3.OPEN_READONLY);
  try {
    return { compaction, after: await databaseSpaceStats(afterDb), closedMain: true };
  } finally {
    await closeDb(afterDb);
  }
}

async function runArchive(
  dbPath,
  {
    olderThanDays = DEFAULT_OLDER_THAN_DAYS,
    dryRun = false,
    compact = false,
    batchSize = DEFAULT_BATCH_SIZE,
    busyTimeoutMs = 10_000,
    nowMs = Date.now(),
    Database = sqlite3.Database,
  },
) {
  const startedAt = Date.now();
  const cutoffIso = computeCutoffIso(olderThanDays, nowMs);
  const archivePath = getArchivePath(dbPath);

  if (dryRun) {
    const stats = await getColdTraceArchiveStats(dbPath, { olderThanDays, Database, nowMs });
    return {
      status: 'dry-run',
      cutoffIso,
      archivePath,
      eligible: stats.eligible,
      eligibleTotal: stats.eligibleTotal,
      moved: zeroCounts(),
      movedTotal: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  let mainDb = await openDb(Database, dbPath, sqlite3.OPEN_READWRITE);
  let archiveDb = null;
  const moved = zeroCounts();
  const batchDigests = [];

  try {
    await dbExec(mainDb, `PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}; PRAGMA temp_store = FILE;`);
    const before = await databaseSpaceStats(mainDb);
    const tables = await listExistingTables(mainDb, 'main');

    archiveDb = await openDb(Database, archivePath, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE);
    await ensureArchiveSchema(mainDb, archiveDb);
    await closeDb(archiveDb);
    archiveDb = null;

    const escaped = archivePath.replace(/'/g, "''");
    await dbExec(mainDb, `ATTACH DATABASE '${escaped}' AS archive`);
    const safeBatch = Math.max(10, Math.min(2000, Math.floor(batchSize)));

    await archiveAgentBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests);
    await archiveWorkflowBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests);
    await archiveOrphanLlmBatches(mainDb, cutoffIso, safeBatch, tables, moved, batchDigests);

    const movedTotal = Object.values(moved).reduce((a, b) => a + b, 0);
    const checksum = crypto.createHash('sha256').update(batchDigests.join('|') || 'none').digest('hex');

    if (movedTotal > 0) {
      await dbRun(
        mainDb,
        `INSERT INTO archive.archive_runs(id, action, cutoff_iso, counts_json, checksum) VALUES(?, 'archive', ?, ?, ?)`,
        [crypto.randomUUID(), cutoffIso, JSON.stringify(moved), checksum],
      );
      await dbExec(mainDb, 'PRAGMA archive.wal_checkpoint(TRUNCATE)');
    }
    await dbExec(mainDb, 'DETACH DATABASE archive');

    let compaction = null;
    let after;
    if (compact && movedTotal > 0) {
      const done = await finishArchiveCompaction(mainDb, dbPath, Database);
      compaction = done.compaction;
      after = done.after;
      if (done.closedMain) mainDb = null;
    } else {
      await dbExec(mainDb, 'PRAGMA wal_checkpoint(TRUNCATE)');
      after = await databaseSpaceStats(mainDb);
    }

    return {
      status: movedTotal > 0 ? 'complete' : 'noop',
      cutoffIso,
      archivePath,
      moved,
      movedTotal,
      checksum,
      before,
      after,
      bytesFreed: Math.max(0, before.fileBytes - after.fileBytes),
      compaction,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await closeDb(archiveDb);
    await closeDb(mainDb);
  }
}

function buildTimeFilter(col, since, until) {
  const clauses = [];
  const params = [];
  if (since) { clauses.push(`${col} >= ?`); params.push(since); }
  if (until) { clauses.push(`${col} <= ?`); params.push(until); }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

async function restoreAgentBatches(mainDb, { archTables, mainTables, executionIds, since, until, removeFromArchive, safeBatch, restored, restoredLlmIds, batchDigests }) {
  if (!archTables.has('agent_executions') || !mainTables.has('agent_executions')) return;
  let query;
  let params;
  if (Array.isArray(executionIds) && executionIds.length > 0) {
    const ph = executionIds.map(() => '?').join(',');
    query = `SELECT id FROM archive.agent_executions WHERE id IN (${ph}) ORDER BY id ASC`;
    params = executionIds;
  } else {
    const f = buildTimeFilter('start_time', since, until);
    query = `SELECT id FROM archive.agent_executions ${f.where} ORDER BY start_time ASC, id ASC`;
    params = f.params;
  }
  const allParentIds = (await dbAll(mainDb, query, params)).map((r) => r.id);

  for (let i = 0; i < allParentIds.length; i += safeBatch) {
    const parentIds = allParentIds.slice(i, i + safeBatch);
    const ph = parentIds.map(() => '?').join(',');
    const toolIds = archTables.has('agent_tool_executions') && mainTables.has('agent_tool_executions')
      ? (await dbAll(mainDb, `SELECT id FROM archive.agent_tool_executions WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];
    const llmIds = archTables.has('llm_calls') && mainTables.has('llm_calls')
      ? (await dbAll(mainDb, `SELECT id FROM archive.llm_calls WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];

    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const pRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'agent_executions', parentIds);
      const tRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'agent_tool_executions', toolIds);
      const lRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'llm_calls', llmIds);
      if (removeFromArchive) {
        if (toolIds.length) await deleteByIds(mainDb, 'archive', 'agent_tool_executions', toolIds);
        if (llmIds.length) await deleteByIds(mainDb, 'archive', 'llm_calls', llmIds);
        await deleteByIds(mainDb, 'archive', 'agent_executions', parentIds);
      }
      await dbExec(mainDb, 'COMMIT');
      restored.agent_executions += pRes.copied;
      restored.agent_tool_executions += tRes.copied;
      restored.llm_calls += lRes.copied;
      for (const id of llmIds) restoredLlmIds.add(id);
      batchDigests.push(pRes.digest, tRes.digest, lRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function restoreWorkflowBatches(mainDb, { archTables, mainTables, since, until, removeFromArchive, safeBatch, restored, batchDigests }) {
  if (!archTables.has('workflow_executions') || !mainTables.has('workflow_executions')) return;
  const f = buildTimeFilter('start_time', since, until);
  const allWfIds = (
    await dbAll(mainDb, `SELECT id FROM archive.workflow_executions ${f.where} ORDER BY start_time ASC, id ASC`, f.params)
  ).map((r) => r.id);

  for (let i = 0; i < allWfIds.length; i += safeBatch) {
    const parentIds = allWfIds.slice(i, i + safeBatch);
    const ph = parentIds.map(() => '?').join(',');
    const nodeIds = archTables.has('node_executions') && mainTables.has('node_executions')
      ? (await dbAll(mainDb, `SELECT id FROM archive.node_executions WHERE execution_id IN (${ph})`, parentIds)).map((r) => r.id)
      : [];

    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const pRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'workflow_executions', parentIds);
      const nRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'node_executions', nodeIds);
      if (removeFromArchive) {
        if (nodeIds.length) await deleteByIds(mainDb, 'archive', 'node_executions', nodeIds);
        await deleteByIds(mainDb, 'archive', 'workflow_executions', parentIds);
      }
      await dbExec(mainDb, 'COMMIT');
      restored.workflow_executions += pRes.copied;
      restored.node_executions += nRes.copied;
      batchDigests.push(pRes.digest, nRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function restoreOrphanLlmBatches(mainDb, { archTables, mainTables, since, until, removeFromArchive, safeBatch, restored, restoredLlmIds, batchDigests }) {
  if (!archTables.has('llm_calls') || !mainTables.has('llm_calls')) return;
  const f = buildTimeFilter('ts', since, until);
  const allLlmIds = (
    await dbAll(mainDb, `SELECT id FROM archive.llm_calls ${f.where} ORDER BY ts ASC, id ASC`, f.params)
  )
    .map((r) => r.id)
    .filter((id) => !restoredLlmIds.has(id));

  for (let i = 0; i < allLlmIds.length; i += safeBatch) {
    const ids = allLlmIds.slice(i, i + safeBatch);
    await dbExec(mainDb, 'BEGIN IMMEDIATE');
    try {
      const lRes = await copyAndVerifyByIds(mainDb, 'archive', 'main', 'llm_calls', ids);
      if (removeFromArchive) await deleteByIds(mainDb, 'archive', 'llm_calls', ids);
      await dbExec(mainDb, 'COMMIT');
      restored.llm_calls += lRes.copied;
      batchDigests.push(lRes.digest);
    } catch (err) {
      await dbExec(mainDb, 'ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function runRestore(
  dbPath,
  {
    since = null,
    until = null,
    executionIds = null,
    removeFromArchive = false,
    batchSize = DEFAULT_BATCH_SIZE,
    busyTimeoutMs = 10_000,
    Database = sqlite3.Database,
  },
) {
  const startedAt = Date.now();
  const archivePath = getArchivePath(dbPath);
  if (!fs.existsSync(archivePath)) {
    return { status: 'noop:no-archive', restored: zeroCounts(), restoredTotal: 0, durationMs: Date.now() - startedAt };
  }

  const mainDb = await openDb(Database, dbPath, sqlite3.OPEN_READWRITE);
  const restored = zeroCounts();
  const restoredLlmIds = new Set();
  const batchDigests = [];

  try {
    await dbExec(mainDb, `PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}; PRAGMA temp_store = FILE;`);
    const escaped = archivePath.replace(/'/g, "''");
    await dbExec(mainDb, `ATTACH DATABASE '${escaped}' AS archive`);
    const archTables = await listExistingTables(mainDb, 'archive');
    const mainTables = await listExistingTables(mainDb, 'main');
    const safeBatch = Math.max(10, Math.min(2000, Math.floor(batchSize)));
    const ctx = { archTables, mainTables, executionIds, since, until, removeFromArchive, safeBatch, restored, restoredLlmIds, batchDigests };

    await restoreAgentBatches(mainDb, ctx);
    if (!executionIds) {
      await restoreWorkflowBatches(mainDb, ctx);
      await restoreOrphanLlmBatches(mainDb, ctx);
    }

    const restoredTotal = Object.values(restored).reduce((a, b) => a + b, 0);
    const checksum = crypto.createHash('sha256').update(batchDigests.join('|') || 'none').digest('hex');

    if (restoredTotal > 0 && archTables.has('archive_runs')) {
      await dbRun(
        mainDb,
        `INSERT INTO archive.archive_runs(id, action, cutoff_iso, counts_json, checksum) VALUES(?, 'restore', ?, ?, ?)`,
        [crypto.randomUUID(), since || until || 'all', JSON.stringify(restored), checksum],
      );
    }

    await dbExec(mainDb, 'DETACH DATABASE archive');
    return {
      status: restoredTotal > 0 ? 'complete' : 'noop',
      restored,
      restoredTotal,
      checksum,
      removeFromArchive,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await closeDb(mainDb);
  }
}

/** Archive completed traces older than `olderThanDays`. Single-flight per process; never throws. */
export async function archiveColdTraces(dbPath, options = {}) {
  if (options.dryRun) {
    return runArchive(dbPath, options).catch((err) => ({ status: 'error', error: err.message }));
  }
  if (activeJob) return { status: 'skipped:already-running', action: activeAction };
  activeAction = 'archive';
  activeJob = runArchive(dbPath, options)
    .catch((err) => ({ status: 'error', error: err.message }))
    .then((result) => {
      lastReport = { ...result, action: 'archive', finishedAt: new Date().toISOString() };
      return result;
    })
    .finally(() => {
      activeJob = null;
      activeAction = null;
    });
  return activeJob;
}

/** Restore archived traces back into `dbPath`. Single-flight per process; never throws. */
export async function restoreColdTraces(dbPath, options = {}) {
  if (activeJob) return { status: 'skipped:already-running', action: activeAction };
  activeAction = 'restore';
  activeJob = runRestore(dbPath, options)
    .catch((err) => ({ status: 'error', error: err.message }))
    .then((result) => {
      lastReport = { ...result, action: 'restore', finishedAt: new Date().toISOString() };
      return result;
    })
    .finally(() => {
      activeJob = null;
      activeAction = null;
    });
  return activeJob;
}

// ── Read-only read-through helpers for MemorySearchService (recall & get_trace) ──

export async function searchArchivedExecutions({ dbPath, ftsQuery, since, until, userId, limit = 50, Database = sqlite3.Database }) {
  if (!dbPath || !ftsQuery) return [];
  const archivePath = getArchivePath(dbPath);
  if (!fs.existsSync(archivePath)) return [];

  const archDb = await openDb(Database, archivePath, sqlite3.OPEN_READONLY).catch(() => null);
  if (!archDb) return [];
  try {
    const tables = await listExistingTables(archDb, 'main');
    if (!tables.has('agent_executions_fts')) return [];
    const where = ['agent_executions_fts MATCH ?', 'agent_executions_fts.user_id = ?'];
    const params = [ftsQuery, userId];
    if (since) {
      where.push('agent_executions_fts.start_time >= ?');
      params.push(since);
    }
    if (until) {
      where.push('agent_executions_fts.start_time <= ?');
      params.push(until);
    }
    params.push(limit);
    const sql = `
      SELECT
        doc_id AS id,
        agent_id,
        conversation_id,
        agent_name,
        initial_prompt,
        final_response,
        status,
        start_time,
        end_time,
        provider,
        model,
        snippet(agent_executions_fts, -1, '«', '»', '…', 16) AS snippet,
        bm25(agent_executions_fts) AS score
      FROM agent_executions_fts
      WHERE ${where.join(' AND ')}
      ORDER BY score LIMIT ?`;
    const rows = await dbAll(archDb, sql, params);
    return rows.map((r) => ({
      kind: 'execution',
      id: r.id,
      timestamp: r.start_time,
      title: `${r.agent_name || 'Agent'} run · ${r.status}`,
      snippet: r.snippet || String(r.initial_prompt || '').slice(0, 200),
      score: r.score,
      meta: {
        execution_id: r.id,
        conversation_id: r.conversation_id,
        agent_id: r.agent_id,
        agent_name: r.agent_name,
        status: r.status,
        provider: r.provider,
        model: r.model,
        end_time: r.end_time,
        archived: true,
      },
    }));
  } catch {
    return [];
  } finally {
    await closeDb(archDb);
  }
}

export async function listArchivedExecutions({ dbPath, since, until, userId, limit = 50, Database = sqlite3.Database }) {
  if (!dbPath) return [];
  const archivePath = getArchivePath(dbPath);
  if (!fs.existsSync(archivePath)) return [];

  const archDb = await openDb(Database, archivePath, sqlite3.OPEN_READONLY).catch(() => null);
  if (!archDb) return [];
  try {
    const tables = await listExistingTables(archDb, 'main');
    if (!tables.has('agent_executions')) return [];
    const where = ['user_id = ?'];
    const params = [userId];
    if (since) {
      where.push('start_time >= ?');
      params.push(since);
    }
    if (until) {
      where.push('start_time <= ?');
      params.push(until);
    }
    params.push(limit);
    const rows = await dbAll(
      archDb,
      `SELECT id, agent_id, agent_name, conversation_id, status, start_time, end_time, provider, model, initial_prompt, final_response
       FROM agent_executions WHERE ${where.join(' AND ')} ORDER BY start_time DESC LIMIT ?`,
      params,
    );
    return rows.map((r) => ({
      kind: 'execution',
      id: r.id,
      timestamp: r.start_time,
      title: `${r.agent_name || 'Agent'} run · ${r.status}`,
      snippet: String(r.initial_prompt || '').slice(0, 200),
      meta: {
        execution_id: r.id,
        conversation_id: r.conversation_id,
        agent_id: r.agent_id,
        agent_name: r.agent_name,
        status: r.status,
        provider: r.provider,
        model: r.model,
        end_time: r.end_time,
        archived: true,
      },
    }));
  } catch {
    return [];
  } finally {
    await closeDb(archDb);
  }
}

export async function getArchivedTrace({ dbPath, executionId, userId, Database = sqlite3.Database }) {
  if (!dbPath || !executionId) return null;
  const archivePath = getArchivePath(dbPath);
  if (!fs.existsSync(archivePath)) return null;

  const archDb = await openDb(Database, archivePath, sqlite3.OPEN_READONLY).catch(() => null);
  if (!archDb) return null;
  try {
    const tables = await listExistingTables(archDb, 'main');
    if (!tables.has('agent_executions')) return null;
    const exec = await dbGet(
      archDb,
      `SELECT * FROM agent_executions WHERE id = ? AND user_id = ?`,
      [executionId, userId],
    );
    if (!exec) return null;
    const toolCalls = tables.has('agent_tool_executions')
      ? await dbAll(
          archDb,
          `SELECT * FROM agent_tool_executions WHERE execution_id = ? ORDER BY start_time ASC, rowid ASC`,
          [executionId],
        )
      : [];
    for (const tc of toolCalls) {
      try { if (typeof tc.input === 'string' && tc.input) tc.input = JSON.parse(tc.input); } catch (_) { /* keep string */ }
      try { if (typeof tc.output === 'string' && tc.output) tc.output = JSON.parse(tc.output); } catch (_) { /* keep string */ }
    }
    return { ...exec, toolExecutions: toolCalls, archived: true };
  } catch {
    return null;
  } finally {
    await closeDb(archDb);
  }
}
