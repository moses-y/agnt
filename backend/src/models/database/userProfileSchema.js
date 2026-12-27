/**
 * Always-on user profile memory schema.
 *
 * Stores user-approved standing rules and durable basic facts injected into
 * the frozen system prompt of every conversation.
 */

const run = (db, sql, params = []) =>
  new Promise((resolve, reject) => db.run(sql, params, (error) => (error ? reject(error) : resolve())));

export async function initializeUserProfileSchema(db) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS user_profile_items (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('rule', 'fact')),
      category TEXT NOT NULL DEFAULT 'general',
      slot_key TEXT DEFAULT NULL,
      content TEXT NOT NULL,
      source_quote TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
      superseded_by TEXT DEFAULT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
  );

  await run(
    db,
    `CREATE INDEX IF NOT EXISTS idx_user_profile_items_user_status
      ON user_profile_items(user_id, status, sort_order, created_at)`
  );

  await run(
    db,
    `CREATE INDEX IF NOT EXISTS idx_user_profile_items_user_slot
      ON user_profile_items(user_id, slot_key, status)`
  );
}

export default { initializeUserProfileSchema };
