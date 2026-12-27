/**
 * Ranking for memory retrieval: which words of a request identify a topic, how
 * much each one is worth, and which matches are strong enough to show.
 *
 * Pure functions, no database: AgentMemoryModel supplies postings and rows.
 */
import { sanitizeFtsQuery } from './ftsQuery.js';

/** Types that record what the user said. Everything else is a note. */
export const USER_MEMORY_TYPES = Object.freeze(['fact', 'preference', 'correction', 'decision']);

/** Share of the result slots held for user memories whenever enough of them qualify. */
const USER_SLOT_SHARE = 0.6;

/** A lone matching word must be at least this rare to carry a memory by itself. */
const LONE_TERM_WEIGHT = 0.85;
/** Past this many subject words, one shared word says little about the request. */
const LONE_TERM_MAX_SUBJECTS = 6;
/** Prompt matches below this share of the best one in their pool are left out. */
const SHARE_OF_BEST = 0.75;
/** Above 1, one rare word outweighs several fairly common ones. */
const RARITY_EXPONENT = 1.5;
/** Memories without the user's own words, or a recorded lesson, count for less. */
const UNQUOTED_TRUST = 0.5;
/** A memory opens with its subject. Words matched only after that count for less. */
const SUBJECT_CHARS = 300;
const DETAIL_SHARE = 0.6;
/** Two memories sharing this much wording are one memory for display purposes. */
const DUPLICATE_OVERLAP = 0.6;

const MAX_PROMPT_TERMS = 24;
const MAX_QUERY_CHARS = 4000;
const LONG_MEMORY_CHARS = 600;

/**
 * Score a memory needs before it is added to a prompt. It rises with the number
 * of subject words, because a longer request matches more memories by accident.
 */
function promptScoreFloor(termCount) {
  return 0.2 + 0.3 * Math.sqrt(Math.max(1, termCount));
}

/**
 * Words people use to phrase a request rather than to name its subject.
 * Rarity alone cannot remove them: they are common in speech but uncommon in
 * stored memories, so weighting by the store would treat them as distinctive.
 */
const REQUEST_WORDS = new Set((
  'a an the and or but nor so if then than that this these those there here it its is am are was were be been being '
  + 'i me my mine we us our ours you your yours he him his she her hers they them their theirs who whom whose which what when where why how '
  + 'im ive ill id youre youve youll were weve well theyre theyve hes shes thats whats heres theres lets dont doesnt didnt isnt arent wasnt werent wont wouldnt cant couldnt shouldnt havent hasnt hadnt aint gonna wanna gotta '
  + 'do does did done doing have has had having can could will would shall should may might must to of in on at by for with from as into onto over under up down out off about above below between through during before after again '
  + 'not no yes yeah yep nope ok okay sure please pls plz thanks thank hey hi hello um uh uhm hmm oh ah eh lol omg wow damn hell shit fuck fucking fucked goddamn goddammit '
  + 'get gets got getting go goes going gone went come comes came coming put puts take takes took taken give gives gave given make makes made making let see sees saw seen look looks looked looking find finds found finding '
  + 'check checks checked checking show shows showed tell tells told say says said saying ask asks asked asking know knows knew known think thinks thought want wants wanted need needs needed try tries tried trying use uses used using '
  + 'help helps keep keeps kept start starts started stop stops stopped run runs ran running work works worked working do redo fix fixed pull pulls push open opens opened close call calls called send sends sent seem seems feel feels like likes liked love hate '
  + 'thing things stuff something anything everything nothing someone anyone everyone somebody anybody everybody one ones two three four five first second last next new old other another same different each every all any some many much more most few less least lot lots bit little big small whole part '
  + 'good great better best bad worse worst nice cool right wrong real really actually literally basically probably maybe perhaps kind kinda sort sorta way ways very too also just only even still already yet ever never always often usually sometimes now soon later today tonight tomorrow yesterday day days week weeks month months year years time times hour hours minute minutes '
  + 'back around away together both either neither else because since until while though although however whatever whenever wherever whether per via etc such own able possible easy easily quick quickly fast hard long short high low full empty ready early late '
  + 'people person guy guys man men woman women '
  + 'question questions answer answers idea ideas example examples reason point issue issues problem problems case cases detail details info information list lists note notes '
  + 'ahead implement continue proceed review investigate explain describe summarize create build update add remove change changes changed write read set'
).split(/\s+/));

const bareTerm = (term) => String(term).replace(/["*]/g, '').trim();

/**
 * The subject words of a request, as FTS5 prefix terms.
 *
 * Words of three letters or fewer match exactly: as prefixes they would match
 * unrelated longer words. Punctuated identifiers stay whole as phrases.
 */
export function promptTerms(query) {
  const terms = new Set();
  const text = String(query ?? '').slice(0, MAX_QUERY_CHARS).toLowerCase().replace(/[\u2018\u2019']/g, '');
  for (const raw of text.split(/\s+/)) {
    const word = raw.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (word.length < 2 || REQUEST_WORDS.has(word) || /^\d{1,3}$/.test(word)) continue;
    const parts = word.split(/[^a-z0-9]+/).filter(Boolean);
    if (parts.length > 6 || parts.every((part) => REQUEST_WORDS.has(part))) continue;
    const term = parts.length === 1 && word.length <= 3 ? `"${word}"` : sanitizeFtsQuery(word);
    if (term) terms.add(term);
    if (terms.size >= MAX_PROMPT_TERMS) break;
  }
  return [...terms];
}

/**
 * Rarity of a term among `total` memories, scaled to 0..1 so one threshold
 * works for a store of thirty memories and a store of thirty thousand.
 */
export function termWeight(documentCount, total) {
  if (!(documentCount > 0) || !(total > 0)) return 0;
  return Math.min(1, Math.log(1 + total / documentCount) / Math.log(1 + total));
}

/** A term found in more memories than this says nothing about which one is meant. */
export function commonTermLimit(total) {
  return Math.max(25, Math.ceil(total * 0.1));
}

/** The memory itself, without the quote and source lines stored under it. */
export function memoryBody(content) {
  return String(content ?? '').split(/\n(?:User statement|Source execution|Source conversation):/)[0].trim();
}

function bodyWords(content) {
  return new Set(memoryBody(content).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length >= 3));
}

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / (a.size + b.size - shared);
}

const normalizedText = (text) => ` ${String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;

/** Whether normalized text contains a term, allowing the word endings the index folds. */
function containsTerm(text, term) {
  const word = bareTerm(term).toLowerCase();
  if (!term.endsWith('*')) return text.includes(` ${word} `);
  return text.includes(` ${word.length > 4 ? word.replace(/(?:ing|ed|es|s)$/, '') : word}`);
}

function textHits(row, terms) {
  const text = normalizedText(row.content);
  return new Set(terms.filter((term) => containsTerm(text, term)));
}

function subjectText(row) {
  return normalizedText(memoryBody(row.content).replace(/^Lesson v1\nWhen: /, '').slice(0, SUBJECT_CHARS));
}

const TYPE_FACTOR = Object.freeze({ correction: 1.15, preference: 1.1, fact: 1, decision: 1, context: 0.75 });

function trustFactor(row) {
  const content = String(row.content ?? '');
  if (String(row.id).startsWith('lesson-') || content.includes('\nUser statement:')) return 1;
  return (TYPE_FACTOR[row.memory_type] ?? 0.6) * UNQUOTED_TRUST;
}

const isUserMemory = (row) => USER_MEMORY_TYPES.includes(row.memory_type);
const createdAt = (row) => String(row.created_at ?? '').slice(0, 19).replace('T', ' ');

/**
 * Orders rows by the summed weight of the terms they match.
 *
 * `_hits` (term → weight) comes from the index. Rows without it are matched on
 * their text and weighted by rarity within the rows given.
 */
export function scoreMemories(rows, terms) {
  let weights = null;
  const hitsFor = (row) => {
    if (row._hits) return row._hits;
    if (!weights) {
      const found = rows.map((candidate) => textHits(candidate, terms));
      weights = new Map(terms.map((term) => [term, termWeight(found.filter((hits) => hits.has(term)).length, rows.length)]));
    }
    return new Map([...textHits(row, terms)].map((term) => [term, weights.get(term)]));
  };
  const scored = [];
  for (const row of rows) {
    const matched = [...hitsFor(row)].filter(([, weight]) => weight > 0);
    if (!matched.length) continue;
    const subject = subjectText(row);
    const share = (term) => (containsTerm(subject, term) ? 1 : DETAIL_SHARE);
    const length = String(row.content ?? '').length;
    const factor = trustFactor(row) * (length > LONG_MEMORY_CHARS ? Math.sqrt(LONG_MEMORY_CHARS / length) : 1);
    scored.push({
      row,
      score: factor * matched.reduce((sum, [term, weight]) => sum + share(term) * weight ** RARITY_EXPONENT, 0),
      loneWeight: matched.length === 1 ? factor * share(matched[0][0]) * matched[0][1] : null,
    });
  }
  return scored.sort((a, b) => b.score - a.score
    || createdAt(b.row).localeCompare(createdAt(a.row))
    || String(a.row.id).localeCompare(String(b.row.id)));
}

/**
 * The scored memories strong enough to add to a prompt unasked. Each pool is
 * measured against its own best match, so a strong note never hides a user memory.
 */
export function strongMatches(scored, termCount) {
  const floor = promptScoreFloor(termCount);
  const strong = scored.filter((item) => (item.loneWeight === null
    ? item.score >= floor
    : termCount <= LONE_TERM_MAX_SUBJECTS && item.loneWeight >= LONE_TERM_WEIGHT));
  const bestOf = (user) => strong.reduce((best, item) => (isUserMemory(item.row) === user ? Math.max(best, item.score) : best), 0);
  const best = { user: bestOf(true), notes: bestOf(false) };
  return strong.filter((item) => item.score >= SHARE_OF_BEST * (isUserMemory(item.row) ? best.user : best.notes));
}

/**
 * Fills `limit` slots: user memories hold their share first, then whatever
 * scores best takes the rest. With `collapseRestated`, memories that say the
 * same thing count once and the newest wording is kept.
 */
export function selectMemories(scored, limit, { collapseRestated = false } = {}) {
  const kept = [];
  for (const item of scored) {
    const words = bodyWords(item.row.content);
    const twin = collapseRestated && kept.find((other) => isUserMemory(other.row) === isUserMemory(item.row) && overlap(other.words, words) >= DUPLICATE_OVERLAP);
    if (!twin) kept.push({ ...item, words });
    else if (createdAt(item.row) > createdAt(twin.row)) Object.assign(twin, { row: item.row, words });
  }
  const reserved = kept.filter((item) => isUserMemory(item.row)).slice(0, Math.ceil(limit * USER_SLOT_SHARE));
  const chosen = new Set(reserved);
  for (const item of kept) {
    if (chosen.size >= limit) break;
    chosen.add(item);
  }
  return kept.filter((item) => chosen.has(item)).map((item) => item.row);
}
