import { randomUUID } from 'node:crypto';
import db from './database/index.js';
import { initializeUserProfileSchema } from './database/userProfileSchema.js';

export const PROFILE_KINDS = Object.freeze(['rule', 'fact']);
export const PROFILE_CATEGORIES = Object.freeze([
  'rule',
  'identity',
  'account',
  'person',
  'device',
  'workspace',
  'preference',
  'general',
]);
export const MAX_PROFILE_CONTENT_CHARS = 500;
export const MAX_PROFILE_QUOTE_CHARS = 500;
export const DEFAULT_PROFILE_PROMPT_MAX_CHARS = 4000;

const ensuredDbs = new WeakSet();

function dbRun(conn, sql, params = []) {
  return new Promise((resolve, reject) => {
    conn.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve({ changes: this?.changes ?? 0, lastID: this?.lastID ?? null });
    });
  });
}

function dbGet(conn, sql, params = []) {
  return new Promise((resolve, reject) => {
    conn.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
  });
}

function dbAll(conn, sql, params = []) {
  return new Promise((resolve, reject) => {
    conn.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

async function ensureSchema(conn) {
  if (ensuredDbs.has(conn)) return;
  await initializeUserProfileSchema(conn);
  ensuredDbs.add(conn);
}

export function normalizeSlotKey(raw) {
  if (raw == null) return null;
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);
  return cleaned || null;
}

export function normalizeCategory(raw, kind) {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (PROFILE_CATEGORIES.includes(cleaned)) return cleaned;
  return kind === 'rule' ? 'rule' : 'general';
}

function normalizeContent(raw) {
  const cleaned = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!cleaned) {
    const err = new Error('Profile item content is required.');
    err.status = 400;
    throw err;
  }
  return cleaned.slice(0, MAX_PROFILE_CONTENT_CHARS);
}

function normalizeKind(raw) {
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!PROFILE_KINDS.includes(cleaned)) {
    const err = new Error('Profile item kind must be "rule" or "fact".');
    err.status = 400;
    throw err;
  }
  return cleaned;
}

function normalizeQuote(raw) {
  if (raw == null) return null;
  const cleaned = String(raw).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, MAX_PROFILE_QUOTE_CHARS) : null;
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    category: row.category,
    slotKey: row.slot_key || null,
    content: row.content,
    sourceQuote: row.source_quote || null,
    status: row.status,
    supersededBy: row.superseded_by || null,
    sortOrder: Number.isFinite(row.sort_order) ? row.sort_order : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Format active profile items into a deterministic system-prompt section.
 * Ordering is strictly deterministic so cached prompt prefixes never jitter.
 */
export function formatProfilePromptSection(items = [], { maxChars = DEFAULT_PROFILE_PROMPT_MAX_CHARS } = {}) {
  const active = (Array.isArray(items) ? items : [])
    .filter((item) => item && (item.status === undefined || item.status === 'active') && typeof item.content === 'string' && item.content.trim())
    .slice()
    .sort((a, b) => {
      const orderDiff = (a.sortOrder ?? a.sort_order ?? 0) - (b.sortOrder ?? b.sort_order ?? 0);
      if (orderDiff !== 0) return orderDiff;
      const createdDiff = String(a.createdAt ?? a.created_at ?? '').localeCompare(String(b.createdAt ?? b.created_at ?? ''));
      if (createdDiff !== 0) return createdDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

  if (active.length === 0) return '';

  const rules = active.filter((item) => item.kind === 'rule');
  const facts = active.filter((item) => item.kind !== 'rule');

  const header =
    '## Always-On User Profile\n' +
    'Standing rules and durable facts about the user. Apply these in every chat without asking the user to repeat them. If the user explicitly overrides one in the current conversation, follow the current instruction.';

  const lines = [header];
  let currentLength = header.length;

  const appendGroup = (title, groupItems) => {
    if (groupItems.length === 0) return;
    const heading = `\n\n### ${title}`;
    if (currentLength + heading.length >= maxChars) return;

    const groupLines = [];
    let groupLen = heading.length;
    for (const item of groupItems) {
      const catTag = item.category && item.category !== 'rule' && item.category !== 'general'
        ? `[${item.category}] `
        : '';
      const bullet = `\n- ${catTag}${item.content.trim()}`;
      if (currentLength + groupLen + bullet.length > maxChars) break;
      groupLines.push(bullet);
      groupLen += bullet.length;
    }
    if (groupLines.length > 0) {
      lines.push(heading + groupLines.join(''));
      currentLength += groupLen;
    }
  };

  appendGroup('Standing Rules', rules);
  appendGroup('Basic Facts', facts);

  return lines.length > 1 ? lines.join('') : '';
}

export class UserProfileMemoryModel {
  static async list(userId, { includeInactive = false, kind = null, dbConn = db } = {}) {
    if (!userId) return [];
    await ensureSchema(dbConn);
    const clauses = ['user_id = ?'];
    const params = [userId];
    if (!includeInactive) {
      clauses.push("status = 'active'");
    }
    if (kind && PROFILE_KINDS.includes(kind)) {
      clauses.push('kind = ?');
      params.push(kind);
    }
    const rows = await dbAll(
      dbConn,
      `SELECT * FROM user_profile_items
       WHERE ${clauses.join(' AND ')}
       ORDER BY sort_order ASC, created_at ASC, rowid ASC`,
      params
    );
    return rows.map(mapRow);
  }

  static async get(userId, id, { dbConn = db } = {}) {
    if (!userId || !id) return null;
    await ensureSchema(dbConn);
    const row = await dbGet(
      dbConn,
      'SELECT * FROM user_profile_items WHERE id = ? AND user_id = ?',
      [id, userId]
    );
    return mapRow(row);
  }

  static async create(userId, payload = {}, { dbConn = db } = {}) {
    if (!userId) {
      const err = new Error('userId is required.');
      err.status = 400;
      throw err;
    }
    await ensureSchema(dbConn);
    const kind = normalizeKind(payload.kind);
    const content = normalizeContent(payload.content);
    const category = normalizeCategory(payload.category, kind);
    const slotKey = normalizeSlotKey(payload.slotKey ?? payload.slot_key);
    const sourceQuote = normalizeQuote(payload.sourceQuote ?? payload.source_quote);
    const sortOrder = Number.isFinite(Number(payload.sortOrder ?? payload.sort_order))
      ? Math.trunc(Number(payload.sortOrder ?? payload.sort_order))
      : 0;

    // Exact active duplicate check (case-insensitive) avoids storing repeated lines.
    const existingActive = await dbAll(
      dbConn,
      "SELECT * FROM user_profile_items WHERE user_id = ? AND status = 'active'",
      [userId]
    );
    const lowerContent = content.toLowerCase();
    const exactMatch = existingActive.find(
      (row) => row.kind === kind && String(row.content || '').trim().toLowerCase() === lowerContent
    );
    if (exactMatch) {
      return { item: mapRow(exactMatch), supersededId: null, deduplicated: true };
    }

    const id = `prof-${randomUUID()}`;
    let supersededId = null;

    if (slotKey) {
      const priorSlot = existingActive.find((row) => row.slot_key === slotKey);
      if (priorSlot) {
        supersededId = priorSlot.id;
        await dbRun(
          dbConn,
          `UPDATE user_profile_items
           SET status = 'superseded', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ? AND status = 'active'`,
          [id, priorSlot.id, userId]
        );
      }
    }

    await dbRun(
      dbConn,
      `INSERT INTO user_profile_items
        (id, user_id, kind, category, slot_key, content, source_quote, status, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [id, userId, kind, category, slotKey, content, sourceQuote, sortOrder]
    );

    const created = await this.get(userId, id, { dbConn });
    return { item: created, supersededId, deduplicated: false };
  }

  static async update(userId, id, patch = {}, { dbConn = db } = {}) {
    if (!userId || !id) return null;
    await ensureSchema(dbConn);
    const existing = await this.get(userId, id, { dbConn });
    if (!existing) return null;

    const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : existing.kind;
    const content = patch.content !== undefined ? normalizeContent(patch.content) : existing.content;
    const category = patch.category !== undefined ? normalizeCategory(patch.category, kind) : existing.category;
    const slotKey =
      patch.slotKey !== undefined || patch.slot_key !== undefined
        ? normalizeSlotKey(patch.slotKey ?? patch.slot_key)
        : existing.slotKey;
    const sourceQuote =
      patch.sourceQuote !== undefined || patch.source_quote !== undefined
        ? normalizeQuote(patch.sourceQuote ?? patch.source_quote)
        : existing.sourceQuote;
    const sortOrder =
      patch.sortOrder !== undefined || patch.sort_order !== undefined
        ? Math.trunc(Number(patch.sortOrder ?? patch.sort_order) || 0)
        : existing.sortOrder;

    // If assigning a slotKey held by another active row, supersede that older row.
    if (slotKey && existing.status === 'active') {
      await dbRun(
        dbConn,
        `UPDATE user_profile_items
         SET status = 'superseded', superseded_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND slot_key = ? AND id != ? AND status = 'active'`,
        [id, userId, slotKey, id]
      );
    }

    await dbRun(
      dbConn,
      `UPDATE user_profile_items
       SET kind = ?, category = ?, slot_key = ?, content = ?, source_quote = ?, sort_order = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND user_id = ?`,
      [kind, category, slotKey, content, sourceQuote, sortOrder, id, userId]
    );

    return this.get(userId, id, { dbConn });
  }

  static async remove(userId, id, { dbConn = db } = {}) {
    if (!userId || !id) return false;
    await ensureSchema(dbConn);
    const res = await dbRun(
      dbConn,
      'DELETE FROM user_profile_items WHERE id = ? AND user_id = ?',
      [id, userId]
    );
    return res.changes > 0;
  }

  static async buildPromptSection(userId, { maxChars = DEFAULT_PROFILE_PROMPT_MAX_CHARS, dbConn = db } = {}) {
    if (!userId) return '';
    const items = await this.list(userId, { dbConn });
    return formatProfilePromptSection(items, { maxChars });
  }
}

export default UserProfileMemoryModel;
