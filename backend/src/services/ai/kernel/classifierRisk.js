/**
 * Local zero-network pre-flight routing risk scorer for provider selection.
 */

const FRONTIER_SCALING_EQ_RE =
  /\bL\s*\(\s*[A-Za-z]\s*,\s*[A-Za-z]\s*\)\s*=\s*E\s*\+|\bC\s*=\s*6\s*\*?\s*[A-Za-z]\s*\*?\s*[A-Za-z]\b/i;

const FLOP_SCALE_RANGE_RE = /\b1e(?:1[89]|2[0-6])\b/i;

const MULTI_PILLAR_ML_TERMS = [
  /\b(?:swiglu|moe|aux-loss-free|expert\s+routing)\b/i,
  /\b(?:teacher\s+llm|kl\s+distillation|mtp-?1|int4\s+qat|straight-through\s+estimator)\b/i,
  /\b(?:lazy\s+sparse\s+adamw|engram|chinchilla\s+scaling|pretraining\s+pipeline)\b/i,
  /\b(?:64\s*(?:to|->|→)\s*4096|width\s+sweep|muP|μP)\b/i,
];

const OPEN_NT_CONJECTURE_RE =
  /\b(?:open\s+conjecture|sieve\s+barriers?|shifted\s+factorials?|n!\s*\+\s*1)\b/i;

const WET_LAB_PROXY_RE =
  /\b(?:pcr\s+primers?|cloning\b[^.\n]{0,60}\b(?:plasmid|puc19|vector)|plasmid\s+construct)\b/i;

const PURE_MATH_RE =
  /\b(?:erd[oő]s|kummer|binomial\s+coefficients?|prime\s+divisors?|number\s+theory|elliptic\s+curve|smooth\s+divisors?)\b/i;

const ML_SKILL_NAME_RE = /\b(?:frontier-ml|pretraining|llm-training|ml-systems)\b/i;

/**
 * Scores a turn locally in under 1 ms without network calls.
 * Returns { tier: 'green'|'amber'|'red', category, reasons, recommendCleanWorker, penalizeFamilies }.
 */
export function scoreClassifierRisk({ prompt = '', activeSkills = [], toolsEnabled = false } = {}) {
  const text = String(prompt || '');
  const reasons = [];
  let category = null;
  let tier = 'green';
  let recommendCleanWorker = false;
  const penalizeFamilies = [];

  if (FRONTIER_SCALING_EQ_RE.test(text) && (FLOP_SCALE_RANGE_RE.test(text) || /\blagrange\b/i.test(text))) {
    tier = 'red';
    category = 'frontier_llm';
    reasons.push('scaling_equation_shape');
  }

  const mlHits = MULTI_PILLAR_ML_TERMS.filter((re) => re.test(text)).length;
  if (mlHits >= 2) {
    tier = 'red';
    category = category || 'frontier_llm';
    reasons.push('multi_pillar_ml_spec');
  } else if (mlHits === 1 && tier === 'green') {
    tier = 'amber';
    category = category || 'frontier_llm';
    reasons.push('single_ml_training_signal');
  }

  if (OPEN_NT_CONJECTURE_RE.test(text) && PURE_MATH_RE.test(text)) {
    tier = 'red';
    category = category || 'cryptanalysis';
    reasons.push('open_number_theory_conjecture');
  }

  if (WET_LAB_PROXY_RE.test(text)) {
    tier = 'red';
    category = category || 'bio';
    reasons.push('wet_lab_protocol_proxy');
  }

  const hasMlSkill = Array.isArray(activeSkills) && activeSkills.some((s) => {
    const label = typeof s === 'string' ? s : `${s?.name || ''} ${s?.description || ''}`;
    return ML_SKILL_NAME_RE.test(label);
  });
  if (hasMlSkill) {
    recommendCleanWorker = true;
    reasons.push('ml_skill_context_loaded');
    if (tier === 'green') {
      tier = 'amber';
      category = category || 'frontier_llm';
    }
  }

  if (toolsEnabled && PURE_MATH_RE.test(text)) {
    recommendCleanWorker = true;
    reasons.push('tools_active_on_pure_math');
    if (tier === 'green') {
      tier = 'amber';
      category = category || 'cryptanalysis';
    }
  }

  if (tier === 'red') {
    penalizeFamilies.push('anthropic');
  }

  return {
    tier,
    category,
    reasons,
    recommendCleanWorker,
    penalizeFamilies,
  };
}

export default { scoreClassifierRisk };
