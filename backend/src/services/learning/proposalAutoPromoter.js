/**
 * Canary-gated auto-promotion for verified low-risk prompt_patch proposals.
 */
import { invalidatePromotedGuidance } from './learningRuntime.js';

export const DEFAULT_MAX_ACTIVE_PER_CAPABILITY = 4;
export const MAX_GUIDANCE_CHARS = 400;

/**
 * Validate whether a verified prompt_patch proposal is low-risk and eligible
 * for canary promotion.
 */
export function isLowRiskPromptPatch(proposal) {
  if (!proposal || proposal.kind !== 'prompt_patch' || proposal.state !== 'verified') {
    return { eligible: false, reason: 'not_verified_prompt_patch' };
  }
  let patch;
  try {
    patch = typeof proposal.patch_json === 'string' ? JSON.parse(proposal.patch_json) : proposal.patch_json;
  } catch {
    return { eligible: false, reason: 'invalid_patch_json' };
  }
  const text = String(patch?.guidanceText || '').trim();
  if (!text) return { eligible: false, reason: 'empty_guidance' };
  if (text.length > MAX_GUIDANCE_CHARS) return { eligible: false, reason: 'guidance_too_long' };
  if (patch?.targetType && patch.targetType !== 'prompt_guidance') {
    return { eligible: false, reason: 'unsupported_target_type' };
  }
  return { eligible: true, patch, guidanceText: text };
}

/**
 * Promote verified low-risk prompt_patch proposals under a bounded per-capability
 * canary cap. Deduplicates against already-promoted target paths and records
 * rollback metadata so any promoted patch can be reverted in one step.
 */
export async function promoteVerifiedPromptPatches(coordinator, userId, {
  maxActivePerCapability = DEFAULT_MAX_ACTIVE_PER_CAPABILITY,
  dryRun = false,
  nowMs = Date.now(),
} = {}) {
  const verified = await coordinator.all(
    `SELECT * FROM learning_proposals
     WHERE user_id = ? AND kind = 'prompt_patch' AND state = 'verified'
     ORDER BY created_at DESC`,
    [userId]
  );

  const promotedRows = await coordinator.all(
    `SELECT id, capability, target_path, patch_json FROM learning_proposals
     WHERE user_id = ? AND kind = 'prompt_patch' AND state = 'promoted'`,
    [userId]
  );

  const activeTargets = new Set(promotedRows.map((r) => String(r.target_path || '').trim()).filter(Boolean));
  const activeGuidance = new Set(
    promotedRows
      .map((r) => {
        try { return String(JSON.parse(r.patch_json || '{}')?.guidanceText || '').trim().toLowerCase(); } catch { return ''; }
      })
      .filter(Boolean)
  );
  const countByCap = new Map();
  for (const r of promotedRows) {
    const cap = String(r.capability || 'default');
    countByCap.set(cap, (countByCap.get(cap) || 0) + 1);
  }

  const promoted = [];
  const skipped = [];

  for (const proposal of verified) {
    const check = isLowRiskPromptPatch(proposal);
    if (!check.eligible) {
      skipped.push({ id: proposal.id, reason: check.reason });
      continue;
    }

    const target = String(proposal.target_path || '').trim();
    const guidanceKey = check.guidanceText.toLowerCase();
    const cap = String(proposal.capability || 'default');

    if ((target && activeTargets.has(target)) || activeGuidance.has(guidanceKey)) {
      skipped.push({ id: proposal.id, reason: 'duplicate_active_guidance' });
      continue;
    }

    if ((countByCap.get(cap) || 0) >= maxActivePerCapability) {
      skipped.push({ id: proposal.id, reason: 'capability_cap_reached' });
      continue;
    }

    const rollback = JSON.stringify({
      previousState: 'verified',
      promotedBy: 'canary_auto_promoter',
      promotedAt: nowMs,
      revertSql: "UPDATE learning_proposals SET state='reverted', reverted_at=? WHERE id=?",
    });

    if (!dryRun) {
      await coordinator.run(
        `UPDATE learning_proposals
         SET state = 'promoted', promoted_at = ?, updated_at = ?, rollback_json = COALESCE(rollback_json, ?), revision = revision + 1
         WHERE id = ? AND user_id = ? AND state = 'verified'`,
        [nowMs, nowMs, rollback, proposal.id, userId]
      );
    }

    if (target) activeTargets.add(target);
    activeGuidance.add(guidanceKey);
    countByCap.set(cap, (countByCap.get(cap) || 0) + 1);
    promoted.push({ id: proposal.id, title: proposal.title, capability: cap, targetPath: target });
  }

  if (!dryRun && promoted.length > 0) {
    invalidatePromotedGuidance(userId);
  }

  return { dryRun, promoted, skipped, activeTotal: promotedRows.length + promoted.length };
}

export default { isLowRiskPromptPatch, promoteVerifiedPromptPatches, DEFAULT_MAX_ACTIVE_PER_CAPABILITY, MAX_GUIDANCE_CHARS };
