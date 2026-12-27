/**
 * Everyday requests against a small store of invented memories: the memory that
 * answers a request is found, and a request nothing answers gets nothing.
 *
 * Runs on the real schema and search index. scripts/memory-replay.mjs runs the
 * same retrieval over an existing database.
 */
import { describe, it, expect } from 'vitest';
import database, { dbReady } from './database/index.js';
import { setupFullTextSearch } from './database/fts.js';
import Memory from './AgentMemoryModel.js';

const run = (sql, params = []) => new Promise((resolve, reject) => database.run(sql, params, function (error) { error ? reject(error) : resolve(this); }));
const all = (sql, params = []) => new Promise((resolve, reject) => database.all(sql, params, (error, rows) => (error ? reject(error) : resolve(rows))));

await dbReady;
await setupFullTextSearch(database);
for (const id of ['user-1', 'user-2']) await run('INSERT OR IGNORE INTO users(id, name) VALUES(?, ?)', [id, id]);
await run("INSERT OR IGNORE INTO agents(id, name, status, created_by) VALUES('orchestrator', 'Orchestrator', 'system', 'user-1')");

const quoted = (text) => `${text}\nUser statement: please remember that\nSource execution: run-1\nSource conversation: chat-1`;
async function store(id, type, content, { user = 'user-1', agent = 'orchestrator', date = '2030-01-01 00:00:00' } = {}) {
  await run('INSERT INTO agent_memory(id, agent_id, user_id, memory_type, content, created_at, updated_at) VALUES(?,?,?,?,?,?,?)', [id, agent, user, type, content, date, date]);
}
const inject = async (query, extra = {}) => (await Memory.searchRelevant({ userId: 'user-1', agentId: 'orchestrator', query, limit: 5, promptInjection: true, ...extra })).map((row) => row.id);

await store('harbor-client', 'fact', quoted('Marisol at Harborlight Bakery is a client. Send her invoices from the billing address.'));
await store('invoice-tone', 'preference', quoted('Invoice emails to clients stay under five sentences.'));
await store('kiln-schedule', 'fact', quoted('The kiln in the pottery studio is booked on Thursdays.'));
await store('telescope', 'fact', quoted('The telescope mount uses a custom counterweight and a 12V supply.'));
await store('garden-lesson', 'context', 'Tomato seedlings were moved to the greenhouse.');
await store('lesson-kiln', 'pattern', 'Lesson v1\nWhen: Programming the pottery kiln for a glaze firing\nDo: Hold at the top temperature\nBoundary: Electric kiln only\nEvidence: Two clean firings');
for (let i = 0; i < 40; i++) await store(`filler-${i}`, 'fact', `Unrelated archive entry number ${i} about shelving and paint.`);
// Far more machine notes than user memories, all sharing the words of one request.
for (let i = 0; i < 400; i++) await store(`note-${i}`, 'workflow_insight', `Bottleneck: invoice workflow for Harborlight Bakery client ${i} waited on the billing step.`);

describe('everyday requests', () => {
  it.each([
    ['one name in a long casual request', 'hey can you check and see if Marisol has replied back or anything, we sent her a few updates last week', 'harbor-client'],
    ['a subject spelled with a different ending', 'pls look at the telescopes thing, the mount is wobbling', 'telescope'],
    ['a lesson matched on when it applies', 'help me set up the glaze firing on the pottery kiln', 'lesson-kiln'],
  ])('finds the memory for %s', async (_, query, expected) => {
    expect(await inject(query)).toContain(expected);
  });

  it.each([
    ['small talk', 'hey can you just go ahead and do that for me please, thanks'],
    ['an unrelated topic', 'why is the violin concerto so difficult to play'],
    ['one incidental word in a long request', 'explain how medieval monks illuminated manuscripts, prepared vellum, mixed pigments, bound codices, and booked commissions from wealthy patrons'],
    ['an empty message', ''],
  ])('adds nothing for %s', async (_, query) => {
    expect(await inject(query)).toEqual([]);
  });
});

describe('user memories and machine notes', () => {
  it('keeps user memories ahead of any number of matching notes', async () => {
    const ids = await inject('draft the Harborlight Bakery invoice for the client billing');
    expect(ids).toContain('harbor-client');
    expect(ids.filter((id) => id.startsWith('note-'))).toEqual([]);
  });

  it('keeps them visible in an explicit search too', async () => {
    const rows = await Memory.searchRelevant({ userId: 'user-1', query: 'harborlight invoice', limit: 10 });
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining(['harbor-client', 'invoice-tone']));
  });

  it('shows a restated memory once, in its newest wording', async () => {
    await store('lens-old', 'preference', quoted('Ship camera lenses in padded blue boxes with foam inserts.'), { date: '2030-01-02 00:00:00' });
    await store('lens-new', 'preference', quoted('Ship camera lenses in padded green boxes with foam inserts.'), { date: '2030-01-03 00:00:00' });
    expect(await inject('pack the camera lenses in boxes')).toEqual(['lens-new']);
  });
});

describe('replacing a memory', () => {
  const write = (content, extra = {}) => Memory.create({ agentId: 'orchestrator', userId: 'user-1', memoryType: 'correction', content: quoted(content), ...extra });
  const row = async (id) => (await all('SELECT * FROM agent_memory WHERE id = ?', [id]))[0];

  it('hides the old memory from retrieval and keeps it readable by id', async () => {
    const old = await write('The sailboat is moored at Pelican Marina.');
    const current = await write('The sailboat is moored at Osprey Marina.', { supersedes: [old] });
    expect(await inject('where is the sailboat moored')).toEqual([current]);
    expect((await Memory.searchRelevant({ userId: 'user-1', query: 'sailboat', limit: 10 })).map((item) => item.id)).toEqual([current]);
    expect((await Memory.findAuthorized({ userId: 'user-1', limit: 50 })).map((item) => item.id)).not.toContain(old);
    const [stored] = await Memory.findAuthorized({ userId: 'user-1', memoryId: old });
    expect(stored).toMatchObject({ superseded_by: current });
    expect(stored.superseded_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(stored.content).toContain('Pelican');
  });

  it('saves nothing when any listed memory cannot be replaced', async () => {
    await store('foreign', 'fact', quoted('Another person keeps bees.'), { user: 'user-2' });
    const before = (await all('SELECT COUNT(*) AS n FROM agent_memory'))[0].n;
    for (const supersedes of [['foreign'], ['no-such-memory'], 'telescope', [''], Array.from({ length: 11 }, (_, i) => `filler-${i}`)]) {
      await expect(write('This save must not happen.', { supersedes })).rejects.toThrow();
    }
    expect((await all('SELECT COUNT(*) AS n FROM agent_memory'))[0].n).toBe(before);
    expect((await row('foreign')).superseded_by).toBeNull();
  });

  it('retires more memories on a repeated save without storing a copy', async () => {
    const old = await write('Violin lessons are on Mondays.');
    const current = await write('Violin lessons are on Fridays.');
    expect(await write('Violin lessons are on Fridays.', { supersedes: [old] })).toBe(current);
    expect((await row(old)).superseded_by).toBe(current);
    await expect(write('Violin lessons are on Fridays.', { supersedes: [current] })).rejects.toThrow('itself');
    expect((await row(current)).superseded_by).toBeNull();
  });

  it('keeps the first replacement when a retired memory is named again', async () => {
    const first = await write('The archive room code is on the red card.');
    const second = await write('The archive room code is on the blue card.', { supersedes: [first] });
    await write('The archive room code is on the white card.', { supersedes: [first, second] });
    expect((await row(first)).superseded_by).toBe(second);
  });

  it('suggests a similar memory without retiring it', async () => {
    const saved = await write('The mountain cabin sleeps six guests and has a wood stove.');
    const later = await write('The mountain cabin sleeps eight guests and has a wood stove.');
    const similar = await Memory.findPossibleConflicts({ userId: 'user-1', agentId: 'orchestrator', content: quoted('The mountain cabin sleeps eight guests and has a wood stove.'), excludeId: later });
    expect(similar.map((item) => item.id)).toEqual([saved]);
    expect((await row(saved)).superseded_by).toBeNull();
    expect(await Memory.findPossibleConflicts({ userId: 'user-2', agentId: 'orchestrator', content: quoted('The mountain cabin sleeps eight guests and has a wood stove.') })).toEqual([]);
  });
});
