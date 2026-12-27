import db from './database/index.js';
import { sanitizeFtsQuery } from '../utils/shared/ftsQuery.js';
import { lessonIdentity } from '../utils/shared/memoryLesson.js';
import generateUUID from '../utils/generateUUID.js';
import { memoryShape, isAutoExtractedMemoryType, AUTO_EXTRACTED_MEMORY_TYPES } from '../utils/shared/memoryShape.js';
import {
  contentTokens,
  isNearDuplicate,
  similarity,
  buildMatchQuery,
  CANDIDATE_LIMIT,
} from '../utils/shared/memorySimilarity.js';
import {
  USER_MEMORY_TYPES,
  promptTerms,
  termWeight,
  commonTermLimit,
  memoryBody,
  scoreMemories,
  strongMatches,
  selectMemories,
} from '../utils/shared/memoryRanking.js';

/** Rows loaded in full for final ranking, per pool. */
const RANKING_WINDOW = 60;
/** Memories one write may replace. */
const MAX_SUPERSEDED_PER_WRITE = 10;

/**
 * AgentMemoryModel — CRUD for the agent_memory table.
 * Persistent memory for agents across conversations.
 */
class AgentMemoryModel {
  /**
   * Ensure the sentinel 'orchestrator' agent row exists before any FK-dependent insert.
   * Why: agent_memory.agent_id has a FK to agents(id), but 'orchestrator' is a virtual
   * ID for global memories, not a user-created agent. We lazy-seed the row here using
   * the current userId as created_by so the FK is always satisfied on first use.
   */
  static _ensureOrchestratorAgent(userId) {
    return new Promise((resolve, reject) => {
      db.run(
        `INSERT OR IGNORE INTO agents (id, name, status, created_by) VALUES ('orchestrator', 'Orchestrator', 'system', ?)`,
        [userId],
        (err) => (err ? reject(err) : resolve())
      );
    });
  }

  /**
   * Create a new memory entry, collapsing near-duplicates.
   *
   * TWO-STAGE MATCH, cheapest first:
   *   1. shape key   — one indexed lookup, catches verbatim-modulo-ids repeats
   *   2. FTS + containment — catches the paraphrases, which is most of them
   *
   * Stage 2 is the one that matters. The extractor is an LLM and it rewords
   * every time, so on the live store exactly TWO of 97,504 rows were
   * byte-identical and the shape key alone only collapses 1.56x. BM25 over the
   * already-populated agent_memory_fts index narrows to a handful of
   * vocabulary-sharing candidates and token containment makes the call —
   * measured at 51.6% of auto-writes blocked. See utils/memorySimilarity.js.
   *
   * A match bumps `occurrence_count` / `last_seen_at` and returns the existing
   * id. The stored CONTENT IS NOT REWRITTEN: we cannot tell which of two
   * paraphrases is better, and rewriting would churn the FTS row and the shape
   * key on every sighting. First wording wins and stays stable.
   *
   * User-set memories always insert — both matchers are lossy, and silently
   * discarding something the user asked to remember is far worse than keeping
   * a redundant row. See AUTO_EXTRACTED_MEMORY_TYPES.
   *
   * `supersedes` lists memories this one replaces. They are checked before the
   * write and retired after it, so a failure can leave both rows active but
   * never neither. They stay stored and readable by id.
   *
   * @returns {Promise<string>} the id of the new OR the matched existing row.
   */
  static async create({ supersedes, ...write }) {
    if (supersedes === undefined || (Array.isArray(supersedes) && supersedes.length === 0)) return this._insert(write);
    const replaced = await this._supersedable(supersedes, write);
    // A repeated save that only adds `supersedes` reuses the row it already wrote.
    const existing = await this._findActiveCopy(write);
    if (existing && replaced.includes(existing)) throw new Error('A memory cannot supersede itself');
    const id = existing || await this._insert(write);
    if (replaced.includes(id)) throw new Error('A memory cannot supersede itself');
    await this._retire(replaced, id, write.userId);
    return id;
  }

  /** The requested ids, once every one is confirmed to be a memory this write may replace. */
  static async _supersedable(ids, { userId, agentId }) {
    if (!Array.isArray(ids) || ids.length > MAX_SUPERSEDED_PER_WRITE || ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error(`supersedes must list 1-${MAX_SUPERSEDED_PER_WRITE} memory ids`);
    }
    const unique = [...new Set(ids.map(id => id.trim()))];
    const { where, params } = this.scope({ userId, agentId });
    const rows = await this._all(
      `SELECT m.id FROM agent_memory m WHERE ${where.join(' AND ')} AND m.id IN (${unique.map(() => '?').join(',')})`,
      [...params, ...unique]);
    const found = new Set(rows.map(row => row.id));
    const missing = unique.filter(id => !found.has(id));
    if (missing.length) throw new Error(`Memory to supersede not found: ${missing.join(', ')}`);
    return unique;
  }

  static async _findActiveCopy({ userId, agentId, memoryType, content }) {
    const [row] = await this._all(
      `SELECT id FROM agent_memory WHERE user_id = ? AND agent_id = ? AND memory_type = ? AND content = ? AND superseded_by IS NULL LIMIT 1`,
      [userId, agentId, memoryType, content]);
    return row?.id || null;
  }

  static _retire(ids, replacementId, userId) {
    return new Promise((resolve, reject) => db.run(
      `UPDATE agent_memory SET superseded_by = ?, superseded_at = ?
       WHERE user_id = ? AND superseded_by IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
      [replacementId, new Date().toISOString(), userId, ...ids],
      function (err) { return err ? reject(err) : resolve(this.changes); }));
  }

  /**
   * Active user memories worded closely enough to `content` that it may
   * replace one of them. A suggestion only: similar wording can also describe
   * two different things, so nothing is retired on the strength of this.
   */
  static async findPossibleConflicts({ userId, agentId, content, excludeId, limit = 3 }) {
    const body = memoryBody(content);
    const tokens = contentTokens(body);
    if (!tokens.size) return [];
    const rows = await this._gather({ userId, agentId, terms: promptTerms(body), pool: 'user' });
    return scoreMemories(rows, [])
      .map(item => item.row)
      .filter(row => row.id !== excludeId && similarity(tokens, contentTokens(memoryBody(row.content))).containment >= 0.5)
      .slice(0, limit);
  }

  static async _insert({ agentId, userId, memoryType, content, sourceConversationId, lesson }) {
    if (agentId === 'orchestrator') {
      await this._ensureOrchestratorAgent(userId);
    }

    if (lesson) {
      if (!userId || memoryType !== 'pattern') throw new Error('Lessons require a user and pattern type');
      const id = lessonIdentity(lesson, userId, agentId);
      // Primary-key conflict makes exact concurrent saves idempotent without a migration.
      await new Promise((resolve, reject) => db.run(
        `INSERT INTO agent_memory (id, agent_id, user_id, memory_type, content, source_conversation_id, occurrence_count, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(id) DO NOTHING`,
        [id, agentId, userId, memoryType, content, sourceConversationId || null, new Date().toISOString()],
        err => err ? reject(err) : resolve()));
      return id;
    }
    const shape = isAutoExtractedMemoryType(memoryType) ? memoryShape(content) : null;
    if (shape) {
      const existing = await this.findByShape(agentId, memoryType, shape);
      if (existing) {
        await this.recordDuplicateSighting(existing.id).catch(() => {});
        return existing.id;
      }
      const similar = await this.findSimilar(agentId, memoryType, content).catch(() => null);
      if (similar) {
        await this.recordDuplicateSighting(similar.id).catch(() => {});
        return similar.id;
      }
    }

    const id = generateUUID();
    const nowIso = new Date().toISOString();
    return new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO agent_memory (id, agent_id, user_id, memory_type, content, source_conversation_id, content_shape, occurrence_count, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [id, agentId, userId, memoryType, content, sourceConversationId || null, shape, nowIso],
        function (err) {
          if (err) reject(err);
          else resolve(id);
        }
      );
    });
  }

  /**
   * Nearest stored memory that describes the same finding, or null.
   *
   * FTS is the BLOCKER and containment is the DECISION — BM25 ranking alone is
   * far too loose to delete a write on, but it reduces 97k rows to a dozen with
   * one indexed query so the exact comparison stays cheap.
   *
   * Scoped to the same agent AND memory_type: a `pattern` and a
   * `workflow_insight` that share vocabulary are different KINDS of claim, and
   * collapsing across types would lose the distinction retrieval depends on.
   */
  static async findSimilar(agentId, memoryType, content) {
    const match = buildMatchQuery(content);
    if (!match) return null;

    const candidates = await new Promise((resolve, reject) => {
      db.all(
        `SELECT doc_id, content FROM agent_memory_fts
         WHERE agent_memory_fts MATCH ?
           AND agent_id = ? AND memory_type = ?
         ORDER BY bm25(agent_memory_fts) LIMIT ?`,
        [match, agentId, memoryType, CANDIDATE_LIMIT],
        (err, rows) => (err ? reject(err) : resolve(rows || []))
      );
    });
    if (candidates.length === 0) return null;

    const tokens = contentTokens(content);
    for (const cand of candidates) {
      if (isNearDuplicate(tokens, contentTokens(cand.content))) {
        return this.findById(cand.doc_id);
      }
    }
    return null;
  }

  static findById(id) {
    return new Promise((resolve, reject) => {
      db.get('SELECT * FROM agent_memory WHERE id = ?', [id], (err, row) => (err ? reject(err) : resolve(row || null)));
    });
  }

  /**
   * Record that a finding recurred.
   *
   * Deliberately does NOT touch `updated_at` — that column is a relevance sort
   * key, so writing it here would make recording a duplicate silently reorder
   * retrieval. Same reasoning as incrementAccess.
   */
  static recordDuplicateSighting(id) {
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE agent_memory
           SET occurrence_count = COALESCE(occurrence_count, 1) + 1,
               last_seen_at = ?,
               relevance_score = MIN(2.0, COALESCE(relevance_score, 1.0) + 0.05)
         WHERE id = ?`,
        [new Date().toISOString(), id],
        function (err) { return err ? reject(err) : resolve(this.changes); }
      );
    });
  }

  /** Existing row with the same normalised shape, if any. */
  static findByShape(agentId, memoryType, shape) {
    return new Promise((resolve, reject) => {
      db.get(
        `SELECT * FROM agent_memory
         WHERE agent_id = ? AND memory_type = ? AND content_shape = ?
         ORDER BY created_at ASC LIMIT 1`,
        [agentId, memoryType, shape],
        (err, row) => (err ? reject(err) : resolve(row || null))
      );
    });
  }

  /**
   * Memory types saved at the user's direction. Authoritative.
   * Shared with findRelevant so the read and write paths cannot disagree.
   */
  static get USER_SET_TYPE_LIST() {
    return ['fact', 'preference', 'correction', 'context', 'prompt_guidance'];
  }

  static get AUTO_TYPE_LIST() {
    return ['pattern', 'tool_insight', 'workflow_insight'];
  }

  /**
   * Tiered read for the `get_agent_memories` tool.
   *
   * The system-prompt path (findRelevant) has quota'd user-set vs
   * auto-extracted candidates since the memory digest work; the TOOL path
   * never got the same treatment and called findByAgentId flat with limit 30.
   * Because auto-extracted rows outnumber user-set ones 5:1 and sort by the
   * same relevance score, the tool returned almost entirely machine noise —
   * observed live as 26 of 30 results being duplicate workflow bottleneck
   * reports. Same tiering, same reason.
   */
  static async findTiered(agentId, { memoryType, limit = 30 } = {}) {
    if (memoryType) {
      return this.findByAgentId(agentId, { memoryType, limit });
    }
    const userQuota = Math.max(1, Math.ceil(limit * 0.8));
    const [userSet, auto] = await Promise.all([
      this.findByAgentId(agentId, { limit: userQuota, memoryTypes: this.USER_SET_TYPE_LIST }),
      this.findByAgentId(agentId, { limit: limit - userQuota, memoryTypes: this.AUTO_TYPE_LIST }),
    ]);
    return [...userSet, ...auto].slice(0, limit);
  }

  /**
   * Find all memories for a specific agent.
   *
   * `memoryType` filters to a single type; `memoryTypes` filters to an
   * IN-list of types (used by retrieval to quota user-set vs. auto-extracted
   * tiers in the candidate pool).
   */
  static findByAgentId(agentId, { memoryType, memoryTypes, limit = 50, userId } = {}) {
    let query = 'SELECT * FROM agent_memory WHERE agent_id = ?';
    const params = [agentId];
    if(userId){query+=' AND user_id = ?';params.push(userId);}

    if (memoryType) { query += ' AND memory_type = ?'; params.push(memoryType); }
    if (Array.isArray(memoryTypes) && memoryTypes.length > 0) {
      const placeholders = memoryTypes.map(() => '?').join(',');
      query += ` AND memory_type IN (${placeholders})`;
      params.push(...memoryTypes);
    }

    // `id` is the final tiebreaker so equal-scoring rows come back in a
    // stable order. Without it SQLite is free to return ties in any order and
    // the memory digest silently reshuffles between builds.
    query += ' ORDER BY relevance_score DESC, updated_at DESC, id ASC LIMIT ?';
    params.push(limit);

    return new Promise((resolve, reject) => {
      db.all(query, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });
  }

  /**
   * Find a single memory by ID.
   */
  static findOne(id) {
    return new Promise((resolve, reject) => {
      db.get('SELECT * FROM agent_memory WHERE id = ?', [id], (err, row) => {
        if (err) reject(err);
        else resolve(row || null);
      });
    });
  }

  /**
   * Find duplicate memory by content similarity (exact match).
   */
  static findDuplicate(agentId, content) {
    return new Promise((resolve, reject) => {
      db.get(
        'SELECT * FROM agent_memory WHERE agent_id = ? AND content = ?',
        [agentId, content],
        (err, row) => {
          if (err) reject(err);
          else resolve(row || null);
        }
      );
    });
  }

  /**
   * Update memory content and relevance.
   *
   * `userId` is REQUIRED and positional, matching `delete()` three methods
   * below, which was already scoped with `AND user_id = ?` while this one was
   * not — same file, same table, opposite treatment.
   *
   * Mandatory rather than optional is the point: an unscoped update is now a
   * call that cannot be written, instead of one that has to be noticed in
   * review.
   */
  static update(id, userId, { content, relevanceScore, memoryType }) {
    if (!userId) {
      return Promise.reject(new Error('AgentMemoryModel.update requires a userId: an unscoped update crosses tenants'));
    }
    const updates = [];
    const params = [];

    if (content !== undefined) { updates.push('content = ?'); params.push(content); }
    if (relevanceScore !== undefined) { updates.push('relevance_score = ?'); params.push(relevanceScore); }
    if (memoryType !== undefined) { updates.push('memory_type = ?'); params.push(memoryType); }

    updates.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);
    params.push(userId);

    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE agent_memory SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`,
        params,
        function (err) {
          if (err) reject(err);
          else resolve(this.changes);
        }
      );
    });
  }

  /**
   * Increment access count (called when memory is used in a prompt).
   *
   * DELIBERATELY DOES NOT TOUCH `updated_at`. That column is a SORT KEY for
   * relevance retrieval (`relevance_score DESC, updated_at DESC`), so bumping
   * it here made reading memory reorder memory: two identical retrievals, run
   * back to back with no writes in between, returned different sets. Observed
   * directly — building the same prompt twice produced digests that disagreed
   * about which memories were shown in full vs gisted.
   *
   * `updated_at` means "the content changed"; access is tracked by
   * `access_count`, which is not a sort key and therefore cannot feed back
   * into ordering.
   */
  static incrementAccess(id) {
    return new Promise((resolve, reject) => {
      db.run(
        'UPDATE agent_memory SET access_count = access_count + 1 WHERE id = ?',
        [id],
        function (err) {
          if (err) reject(err);
          else resolve(this.changes);
        }
      );
    });
  }

  /**
   * Delete a memory entry.
   */
  static delete(id, userId) {
    return new Promise((resolve, reject) => {
      db.run('DELETE FROM agent_memory WHERE id = ? AND user_id = ?', [id, userId], function (err) {
        if (err) reject(err);
        else resolve(this.changes);
      });
    });
  }

  /**
   * Delete all memories for an agent.
   */
  static deleteByAgentId(agentId) {
    return new Promise((resolve, reject) => {
      db.run('DELETE FROM agent_memory WHERE agent_id = ?', [agentId], function (err) {
        if (err) reject(err);
        else resolve(this.changes);
      });
    });
  }

  /**
   * Find all memories for a user (across all agents).
   *
   * Sort defaults to `created_at DESC` so freshly-saved memories never get
   * culled by the LIMIT before the user can see them. Pass `sort: 'relevance'`
   * to fall back to the previous relevance-weighted ordering (used by
   * keyword retrieval, not by the Lab > Memories UI).
   */
  static findByUserId(userId, { limit = 5000, sort = 'recent', memoryTypes } = {}) {
    const orderBy = sort === 'relevance'
      ? 'relevance_score DESC, updated_at DESC, id ASC'
      : 'created_at DESC, id ASC';
    let query = 'SELECT * FROM agent_memory WHERE user_id = ?';
    const params = [userId];
    if (Array.isArray(memoryTypes) && memoryTypes.length > 0) {
      const placeholders = memoryTypes.map(() => '?').join(',');
      query += ` AND memory_type IN (${placeholders})`;
      params.push(...memoryTypes);
    }
    query += ` ORDER BY ${orderBy} LIMIT ?`;
    params.push(limit);
    return new Promise((resolve, reject) => {
      db.all(query, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });
  }

  /** Query the full authorized index before bounding candidates. No exposure writes here. */
  static queryTerms(query) {
    const stop = new Set('the and for are but you all can had her was one our out has have been some them than its over such that this with will each make like from just into what when how where which their would there about could other after these also should please want need help does don do go ahead implement it to of a an is in on as be me my us so okay yes now'.split(' '));
    return [...new Set(String(query || '').slice(0, 4000).toLowerCase().split(/\s+/)
      .map(word => word.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
      .filter(word => word.length >= 2 && !stop.has(word))
      .map(word => sanitizeFtsQuery(word)).filter(Boolean))].slice(0, 16);
  }

  static scope({ userId, agentId, memoryType }) {
    if (!userId) throw new Error('Memory access requires userId');
    const where = ['m.user_id = ?'];
    const params = [userId];
    if (agentId && !['orchestrator', 'agent-chat'].includes(agentId)) {
      where.push('m.agent_id IN (?, ?)'); params.push(agentId, 'orchestrator');
    }
    if (memoryType) { where.push('m.memory_type = ?'); params.push(memoryType); }
    return { where, params };
  }

  static _all(sql, params = []) {
    return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
  }

  /** The subject words of a request. See utils/shared/memoryRanking.js. */
  static promptTerms(query) {
    return promptTerms(query);
  }

  /**
   * Active rows of one pool that match any term, each carrying the weight of
   * every term it matched. Pools are read separately so the size of one never
   * decides what is seen of the other.
   *
   * `skipCommon` ignores terms too widespread to identify a memory. Otherwise
   * such a term contributes its newest matches at a low weight.
   */
  static async _gather({ userId, agentId, memoryType, terms, pool, minRelevance, skipCommon = false }) {
    if (!terms.length) return [];
    const { where, params } = this.scope({ userId, agentId, memoryType });
    where.push('m.superseded_by IS NULL');
    if (pool) {
      where.push(`m.memory_type ${pool === 'user' ? '' : 'NOT '}IN (${USER_MEMORY_TYPES.map(() => '?').join(',')})`);
      params.push(...USER_MEMORY_TYPES);
    }
    if (minRelevance !== undefined) { where.push('COALESCE(m.relevance_score, 1.0) > ?'); params.push(minRelevance); }
    const filter = where.join(' AND ');
    const [{ total }] = await this._all(`SELECT COUNT(*) AS total FROM agent_memory m WHERE ${filter}`, params);
    const limit = commonTermLimit(total);
    const hits = new Map();
    await Promise.all(terms.map(async (term) => {
      const matches = await this._all(
        `SELECT m.id FROM agent_memory_fts JOIN agent_memory m ON m.id = agent_memory_fts.doc_id
         WHERE agent_memory_fts MATCH ? AND ${filter}
         ORDER BY agent_memory_fts.rowid DESC LIMIT ?`, [term, ...params, limit + 1]);
      if (skipCommon && matches.length > limit) return;
      const weight = termWeight(matches.length, total);
      for (const { id } of matches) {
        if (!hits.has(id)) hits.set(id, new Map());
        hits.get(id).set(term, weight);
      }
    }));
    const strength = id => [...hits.get(id).values()].reduce((sum, weight) => sum + weight, 0);
    const ids = [...hits.keys()].sort((x, y) => strength(y) - strength(x) || x.localeCompare(y)).slice(0, RANKING_WINDOW);
    if (!ids.length) return [];
    const rows = await this._all(`SELECT m.* FROM agent_memory m WHERE m.id IN (${ids.map(() => '?').join(',')})`, ids);
    return rows.map(row => ({ ...row, _hits: hits.get(row.id) }));
  }

  /** Ranks candidate rows and returns those strong enough to add to a prompt. */
  static rankPromptInjectionCandidates(rows, terms, limit = 5) {
    return selectMemories(strongMatches(scoreMemories(rows, terms), terms.length), limit, { collapseRestated: true });
  }

  /**
   * Active memories matching a query, best first. `promptInjection` returns
   * only strong matches, and nothing when there are none.
   */
  static async searchRelevant({ userId, agentId, query, memoryType, limit = 5, promptInjection = false }) {
    this.scope({ userId, agentId, memoryType });
    const terms = promptInjection ? promptTerms(query) : this.queryTerms(query);
    if (!terms.length) return [];
    const maxLimit = Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 5));
    const request = { userId, agentId, memoryType, terms, skipCommon: promptInjection, minRelevance: promptInjection && !memoryType ? 0.25 : undefined };
    const pools = await Promise.all((memoryType ? [undefined] : ['user', 'notes']).map(pool => this._gather({ ...request, pool })));
    const rows = pools.flat();
    const selected = promptInjection
      ? this.rankPromptInjectionCandidates(rows, terms, maxLimit)
      : selectMemories(scoreMemories(rows, terms), maxLimit);
    return selected.map(({ _hits, ...row }) => row);
  }

  static findRelevant(agentId, userId, query, limit = 10) {
    return this.searchRelevant({ agentId, userId, query, limit });
  }

  static async findAuthorized({ userId, agentId, memoryId, memoryType, limit = 30 }) {
    const { where, params } = this.scope({ userId, agentId, memoryType });
    // An exact id still reads a replaced memory; a listing shows current ones.
    if (memoryId) { where.push('m.id = ?'); params.push(memoryId); }
    else where.push('m.superseded_by IS NULL');
    return new Promise((resolve, reject) => db.all(
      `SELECT m.* FROM agent_memory m WHERE ${where.join(' AND ')}
       ORDER BY m.updated_at DESC, m.id LIMIT ?`,
      [...params, memoryId ? 1 : Math.max(1, Math.min(50, limit))],
      (err, rows) => err ? reject(err) : resolve(rows || [])));
  }

  /**
   * Count memories for an agent.
   */
  static countByAgentId(agentId) {
    return new Promise((resolve, reject) => {
      db.get('SELECT COUNT(*) as count FROM agent_memory WHERE agent_id = ?', [agentId], (err, row) => {
        if (err) reject(err);
        else resolve(row?.count || 0);
      });
    });
  }

  /**
   * Decay and evict never-accessed auto-extracted memories (access_count = 0)
   * older than `maxAgeDays` or exceeding `maxUnusedRows` oldest-first.
   * Preserves user-set memories, corrections, preferences, and saved lessons.
   */
  static async pruneUnusedStaleMemories({
    maxAgeDays = 30,
    maxUnusedRows = 5000,
    batchSize = 500,
    maxBatches = 20,
    dryRun = true,
    shouldStop = () => false,
  } = {}) {
    const types = [...AUTO_EXTRACTED_MEMORY_TYPES];
    const typePh = types.map(() => '?').join(',');
    const cutoff = new Date(Date.now() - Math.max(1, maxAgeDays) * 86400_000).toISOString();
    const limit = Math.max(1, Math.min(2000, Number(batchSize) || 500));
    const cap = Math.max(1, Math.min(200, Number(maxBatches) || 20));
    const dbAll = (sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, r) => (e ? rej(e) : res(r || []))));
    const dbGet = (sql, params = []) => new Promise((res, rej) => db.get(sql, params, (e, r) => (e ? rej(e) : res(r || null))));
    const dbRun = (sql, params = []) => new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res(this); }));

    let deletedStale = 0;
    let deletedOverCap = 0;

    for (let i = 0; i < cap && !shouldStop(); i++) {
      const rows = await dbAll(
        `SELECT id FROM agent_memory
         WHERE COALESCE(access_count, 0) = 0
           AND memory_type IN (${typePh})
           AND id NOT LIKE 'lesson-%'
           AND COALESCE(last_seen_at, updated_at, created_at) < ?
         ORDER BY COALESCE(last_seen_at, updated_at, created_at) ASC
         LIMIT ?`,
        [...types, cutoff, limit]
      );
      if (rows.length === 0) break;
      if (dryRun) {
        deletedStale += rows.length;
        break;
      }
      const ph = rows.map(() => '?').join(',');
      await dbRun(`DELETE FROM agent_memory WHERE id IN (${ph})`, rows.map((r) => r.id));
      deletedStale += rows.length;
      if (rows.length < limit) break;
    }

    if (!shouldStop() && Number.isFinite(maxUnusedRows) && maxUnusedRows >= 0) {
      const countRow = await dbGet(
        `SELECT COUNT(*) AS n FROM agent_memory
         WHERE COALESCE(access_count, 0) = 0
           AND memory_type IN (${typePh})
           AND id NOT LIKE 'lesson-%'`,
        types
      );
      let excess = Math.max(0, (countRow?.n || 0) - maxUnusedRows);
      for (let i = 0; i < cap && excess > 0 && !shouldStop(); i++) {
        const take = Math.min(limit, excess);
        const rows = await dbAll(
          `SELECT id FROM agent_memory
           WHERE COALESCE(access_count, 0) = 0
             AND memory_type IN (${typePh})
             AND id NOT LIKE 'lesson-%'
           ORDER BY COALESCE(last_seen_at, updated_at, created_at) ASC
           LIMIT ?`,
          [...types, take]
        );
        if (rows.length === 0) break;
        if (dryRun) {
          deletedOverCap += rows.length;
          break;
        }
        const ph = rows.map(() => '?').join(',');
        await dbRun(`DELETE FROM agent_memory WHERE id IN (${ph})`, rows.map((r) => r.id));
        deletedOverCap += rows.length;
        excess -= rows.length;
      }
    }

    return { dryRun: Boolean(dryRun), deletedStale, deletedOverCap, deletedTotal: deletedStale + deletedOverCap };
  }
}

export default AgentMemoryModel;
