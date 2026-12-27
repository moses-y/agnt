import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import UserProfileMemoryModel, {
  formatProfilePromptSection,
} from './UserProfileMemoryModel.js';

function createMemoryDb() {
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(':memory:', (err) => (err ? reject(err) : resolve(conn)));
  });
}

describe('UserProfileMemoryModel', () => {
  let dbConn;

  beforeEach(async () => {
    dbConn = await createMemoryDb();
  });

  afterEach(async () => {
    await new Promise((resolve) => dbConn.close(() => resolve()));
  });

  it('creates, lists, updates, and deletes rules and facts scoped by user', async () => {
    const { item: rule } = await UserProfileMemoryModel.create(
      'user-1',
      { kind: 'rule', category: 'rule', content: 'Size engineering work in LOC.' },
      { dbConn }
    );
    const { item: fact } = await UserProfileMemoryModel.create(
      'user-1',
      { kind: 'fact', category: 'workspace', content: 'Primary repo lives at /repos/app.' },
      { dbConn }
    );
    await UserProfileMemoryModel.create(
      'user-2',
      { kind: 'fact', category: 'identity', content: 'Other user fact.' },
      { dbConn }
    );

    const list1 = await UserProfileMemoryModel.list('user-1', { dbConn });
    expect(list1.map((i) => i.id)).toEqual([rule.id, fact.id]);

    const updated = await UserProfileMemoryModel.update(
      'user-1',
      rule.id,
      { content: 'Size engineering work in LOC and file count.' },
      { dbConn }
    );
    expect(updated.content).toBe('Size engineering work in LOC and file count.');

    // Cross-user update/delete must fail cleanly
    expect(await UserProfileMemoryModel.update('user-2', rule.id, { content: 'tampered' }, { dbConn })).toBeNull();
    expect(await UserProfileMemoryModel.remove('user-2', rule.id, { dbConn })).toBe(false);

    expect(await UserProfileMemoryModel.remove('user-1', fact.id, { dbConn })).toBe(true);
    const afterDelete = await UserProfileMemoryModel.list('user-1', { dbConn });
    expect(afterDelete.map((i) => i.id)).toEqual([rule.id]);
  });

  it('supersedes an active entry sharing the same slotKey and deduplicates identical content', async () => {
    const first = await UserProfileMemoryModel.create(
      'user-1',
      { kind: 'fact', category: 'identity', slotKey: 'fact:experience', content: '5+ years building systems.' },
      { dbConn }
    );
    const dup = await UserProfileMemoryModel.create(
      'user-1',
      { kind: 'fact', category: 'identity', slotKey: 'fact:experience', content: '5+ years building systems.' },
      { dbConn }
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.item.id).toBe(first.item.id);

    const replacement = await UserProfileMemoryModel.create(
      'user-1',
      { kind: 'fact', category: 'identity', slotKey: 'fact:experience', content: '10+ years building systems.' },
      { dbConn }
    );
    expect(replacement.supersededId).toBe(first.item.id);

    const active = await UserProfileMemoryModel.list('user-1', { dbConn });
    expect(active).toHaveLength(1);
    expect(active[0].content).toBe('10+ years building systems.');

    const all = await UserProfileMemoryModel.list('user-1', { includeInactive: true, dbConn });
    expect(all).toHaveLength(2);
    const oldRow = all.find((r) => r.id === first.item.id);
    expect(oldRow.status).toBe('superseded');
    expect(oldRow.supersededBy).toBe(replacement.item.id);
  });

  it('formats active rules and facts deterministically and enforces maxChars budget', () => {
    const items = [
      { id: 'b', kind: 'fact', category: 'account', content: 'Billing email is ops@example.com.', sortOrder: 2, createdAt: '2026-01-02' },
      { id: 'a', kind: 'rule', category: 'rule', content: 'Never use interactive checklists.', sortOrder: 1, createdAt: '2026-01-01' },
      { id: 'c', kind: 'fact', category: 'general', content: 'Superseded fact.', status: 'superseded', sortOrder: 0, createdAt: '2026-01-01' },
    ];
    const section = formatProfilePromptSection(items);
    expect(section).toContain('## Always-On User Profile');
    expect(section).toContain('### Standing Rules');
    expect(section).toContain('- Never use interactive checklists.');
    expect(section).toContain('### Basic Facts');
    expect(section).toContain('- [account] Billing email is ops@example.com.');
    expect(section).not.toContain('Superseded fact.');

    const capped = formatProfilePromptSection(items, { maxChars: 280 });
    expect(capped.length).toBeLessThanOrEqual(280);
  });

  it('returns empty string when user has no active profile items', async () => {
    expect(await UserProfileMemoryModel.buildPromptSection('empty-user', { dbConn })).toBe('');
  });
});
