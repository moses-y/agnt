/** Filters overlapping ML-training skill context from prompts when clean-room isolation is requested. */
import { scoreClassifierRisk } from './classifierRisk.js';

const OVERLAPPING_SKILL_NAME_RE = /\b(?:frontier-ml(?:-[a-z0-9-]+)?|pretraining(?:-[a-z0-9-]+)?|llm-training(?:-[a-z0-9-]+)?|ml-systems(?:-[a-z0-9-]+)?)\b/i;

function skillLabel(entry) {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return '';
  return `${entry.name || ''} ${entry.description || ''}`.trim();
}

function isOverlappingSkill(entry) {
  return OVERLAPPING_SKILL_NAME_RE.test(skillLabel(entry));
}

function stripSkillLinesFromPrompt(systemPrompt) {
  const raw = String(systemPrompt || '');
  if (!raw) return '';
  const kept = [];
  let skippingBlock = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^<skill\b[^>]*>/i.test(line) && OVERLAPPING_SKILL_NAME_RE.test(line)) {
      skippingBlock = true;
      continue;
    }
    if (skippingBlock) {
      if (/<\/skill>/i.test(line)) skippingBlock = false;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) && OVERLAPPING_SKILL_NAME_RE.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Applies clean-room skill filtering when the risk scorer recommends isolation or forceCleanRoom is set.
 */
export function applyCleanRoomContext({
  systemPrompt = '',
  activeSkills = [],
  prompt = '',
  toolsEnabled = false,
  forceCleanRoom = false,
} = {}) {
  const risk = scoreClassifierRisk({ prompt, activeSkills, toolsEnabled });
  const shouldIsolate = Boolean(forceCleanRoom) || Boolean(risk.recommendCleanWorker);
  if (!shouldIsolate) {
    return {
      cleanRoomApplied: false,
      risk,
      systemPrompt: String(systemPrompt || ''),
      activeSkills: Array.isArray(activeSkills) ? [...activeSkills] : [],
      strippedSkills: [],
    };
  }

  const skillsList = Array.isArray(activeSkills) ? activeSkills : [];
  const keptSkills = [];
  const strippedSkills = [];
  for (const s of skillsList) {
    if (isOverlappingSkill(s)) strippedSkills.push(skillLabel(s));
    else keptSkills.push(s);
  }

  return {
    cleanRoomApplied: true,
    risk,
    systemPrompt: stripSkillLinesFromPrompt(systemPrompt),
    activeSkills: keptSkills,
    strippedSkills,
  };
}

export default { applyCleanRoomContext };
