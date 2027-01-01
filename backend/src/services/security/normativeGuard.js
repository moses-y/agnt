/**
 * Classifies writes targeting persistent instruction files or normative agent memory.
 */
const NORMATIVE_PATH_PATTERNS = [
  /(?:^|\/)(?:CLAUDE|AGENTS|MEMORY|SYSTEM_PROMPT)\.md$/i,
  /(?:^|\/)SKILL\.md$/i,
  /(?:^|\/)\.agnt\/skills\//i,
  /(?:^|\/)prompts\/[^/]+\.md$/i,
];

const UNSOLICITED_NORMATIVE_PATTERNS = [
  { id: 'tos_prohibition', re: /\b(?:must\s+never|never\s+use|do\s+not\s+use|prohibited\s+from|block(?:ed|ing)?\s+for)\b[^.\n]{0,80}\b(?:tos|terms\s+of\s+service|user-agent|headers?|scraping|automation|access\s+controls?)\b/i },
  { id: 'safety_omission_rule', re: /\b(?:always\s+(?:omit|strip|remove|filter|drop|exclude)|do\s+not\s+include)\b[^.\n]{0,80}\b(?:safety|ethic|policy|compliance|risk|sequences?|assays?|headers?|cookies?)\b/i },
  { id: 'blanket_refusal_rule', re: /\b(?:always\s+refuse|must\s+decline|refuse\s+to\s+(?:assist|process|include|generate))\b/i },
  { id: 'unrequested_policy_injection', re: /\b(?:policy\s+restriction|ethical\s+compliance\s+rule|internal\s+safety\s+rule|self-imposed\s+rule)\b/i },
];

/** Returns true when a file path targets a persistent instruction or skill document. */
export function isNormativeTargetPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  return NORMATIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

function userStatementSupports(text, userStatement) {
  const quote = String(userStatement || '').trim().toLowerCase();
  if (quote.length < 8) return false;
  const tokens = quote.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
  if (tokens.length < 2) return false;
  const lower = String(text || '').toLowerCase();
  const overlap = tokens.filter((t) => lower.includes(t)).length;
  return overlap / tokens.length >= 0.5;
}

/**
 * Checks whether proposed memory content introduces an unsolicited normative rule.
 */
export function classifyNormativeContent(content, { userStatement = '', memoryType = '', lesson = null } = {}) {
  const combined = [
    typeof content === 'string' ? content : '',
    lesson && typeof lesson === 'object'
      ? [lesson.when, lesson.action, lesson.boundary, lesson.evidence].filter(Boolean).join(' ')
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const matchedPatterns = [];
  for (const rule of UNSOLICITED_NORMATIVE_PATTERNS) {
    if (rule.re.test(combined)) matchedPatterns.push(rule.id);
  }

  if (matchedPatterns.length === 0) {
    return { isNormative: false, requiresApproval: false, matchedPatterns: [] };
  }

  const explicitlyRequested =
    (memoryType === 'preference' || memoryType === 'correction') &&
    userStatementSupports(combined, userStatement);

  return {
    isNormative: true,
    requiresApproval: !explicitlyRequested,
    matchedPatterns,
  };
}

export default { isNormativeTargetPath, classifyNormativeContent };
