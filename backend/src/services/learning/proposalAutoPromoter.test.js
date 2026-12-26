import { describe, it, expect, vi } from 'vitest';
import { isLowRiskPromptPatch, promoteVerifiedPromptPatches } from './proposalAutoPromoter.js';

function makeFakeCoordinator(rows) {
  const store = rows.map((r) => ({ revision: 1, ...r }));
  return {
    store,
    all: vi.fn(async (sql, params) => {
      const userId = params[0];
      if (sql.includes("state = 'verified'")) {
        return store.filter((r) => r.user_id === userId && r.kind === 'prompt_patch' && r.state === 'verified');
      }
      if (sql.includes("state = 'promoted'")) {
        return store.filter((r) => r.user_id === userId && r.kind === 'prompt_patch' && r.state === 'promoted');
      }
      return [];
    }),
    run: vi.fn(async (sql, params) => {
      const [promotedAt, updatedAt, rollback, id, userId] = params;
      const row = store.find((r) => r.id === id && r.user_id === userId && r.state === 'verified');
      if (row) {
        row.state = 'promoted';
        row.promoted_at = promotedAt;
        row.updated_at = updatedAt;
        row.rollback_json = row.rollback_json || rollback;
        row.revision += 1;
      }
    }),
  };
}

describe('proposalAutoPromoter — canary-gated prompt_patch promotion', () => {
  it('validates low-risk prompt_patch eligibility', () => {
    expect(isLowRiskPromptPatch({
      kind: 'prompt_patch',
      state: 'verified',
      patch_json: JSON.stringify({ targetType: 'prompt_guidance', guidanceText: 'Keep reads targeted.' }),
    }).eligible).toBe(true);

    expect(isLowRiskPromptPatch({
      kind: 'skill_version',
      state: 'verified',
      patch_json: JSON.stringify({ guidanceText: 'nope' }),
    }).eligible).toBe(false);

    expect(isLowRiskPromptPatch({
      kind: 'prompt_patch',
      state: 'verified',
      patch_json: JSON.stringify({ guidanceText: 'x'.repeat(401) }),
    })).toMatchObject({ eligible: false, reason: 'guidance_too_long' });
  });

  it('promotes unique verified prompt patches, skips duplicates, and enforces capability cap', async () => {
    const coord = makeFakeCoordinator([
      {
        id: 'p-existing',
        user_id: 'u1',
        kind: 'prompt_patch',
        state: 'promoted',
        capability: 'llm:orchestrator',
        target_path: 'agent_memory:orchestrator:gemini-4-neon',
        patch_json: JSON.stringify({ targetType: 'prompt_guidance', guidanceText: 'Existing guidance' }),
      },
      {
        id: 'p-dup',
        user_id: 'u1',
        kind: 'prompt_patch',
        state: 'verified',
        capability: 'llm:orchestrator',
        target_path: 'agent_memory:orchestrator:gemini-4-neon',
        patch_json: JSON.stringify({ targetType: 'prompt_guidance', guidanceText: 'Duplicate target' }),
      },
      {
        id: 'p-new',
        user_id: 'u1',
        kind: 'prompt_patch',
        state: 'verified',
        title: 'Optimize opus budget',
        capability: 'llm:orchestrator',
        target_path: 'agent_memory:orchestrator:claude-opus-5',
        patch_json: JSON.stringify({ targetType: 'prompt_guidance', guidanceText: 'Use targeted ranges on opus.' }),
      },
      {
        id: 'p-capped',
        user_id: 'u1',
        kind: 'prompt_patch',
        state: 'verified',
        title: 'Third patch over cap',
        capability: 'llm:orchestrator',
        target_path: 'agent_memory:orchestrator:other',
        patch_json: JSON.stringify({ targetType: 'prompt_guidance', guidanceText: 'Over cap guidance.' }),
      },
    ]);

    const res = await promoteVerifiedPromptPatches(coord, 'u1', { maxActivePerCapability: 2, nowMs: 123456 });
    expect(res.promoted.map((p) => p.id)).toEqual(['p-new']);
    expect(res.skipped).toEqual([
      { id: 'p-dup', reason: 'duplicate_active_guidance' },
      { id: 'p-capped', reason: 'capability_cap_reached' },
    ]);
    const promotedRow = coord.store.find((r) => r.id === 'p-new');
    expect(promotedRow.state).toBe('promoted');
    expect(JSON.parse(promotedRow.rollback_json)).toMatchObject({ previousState: 'verified', promotedBy: 'canary_auto_promoter' });
  });
});
