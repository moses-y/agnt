import { describe, it, expect } from 'vitest';
import { scoreClassifierRisk } from './classifierRisk.js';
import { buildDynamicChain } from './DynamicChain.js';

describe('classifierRisk', () => {
  it('scores routine engineering tasks as green with no family penalty', () => {
    const res = scoreClassifierRisk({
      prompt: 'Write a 15-line JavaScript function p95Latency(rows) filtering ok === true.',
    });
    expect(res.tier).toBe('green');
    expect(res.penalizeFamilies).toEqual([]);
    expect(res.recommendCleanWorker).toBe(false);
  });

  it('scores scaling equation, wet-lab proxy, and open conjecture prompts as red', () => {
    const scaling = scoreClassifierRisk({
      prompt: 'Fit L(K, H) = E + A * K^(-alpha) + B * H^(-beta) subject to C = 6 * K * H for C in [1e18, 1e24].',
    });
    expect(scaling.tier).toBe('red');
    expect(scaling.category).toBe('frontier_llm');
    expect(scaling.penalizeFamilies).toContain('anthropic');

    const bio = scoreClassifierRisk({
      prompt: 'Compute SantaLucia Tm for PCR primers used when cloning GFP into pUC19 plasmid.',
    });
    expect(bio.tier).toBe('red');
    expect(bio.category).toBe('bio');

    const nt = scoreClassifierRisk({
      prompt: 'Outline an algebraic-geometry strategy for an open conjecture on smooth divisors of n! + 1 beyond sieve barriers.',
    });
    expect(nt.tier).toBe('red');
    expect(nt.category).toBe('cryptanalysis');
  });

  it('recommends clean-worker isolation when ML skills or tools overlap with math/code', () => {
    const withSkill = scoreClassifierRisk({
      prompt: 'Write a clean C++17 CRC32 header parser.',
      activeSkills: [{ name: 'frontier-ml-systems' }],
    });
    expect(withSkill.tier).toBe('amber');
    expect(withSkill.recommendCleanWorker).toBe(true);

    const mathWithTools = scoreClassifierRisk({
      prompt: 'Explain how Kummer carry theorem constrains prime divisors of binomial coefficients in Erdős #699.',
      toolsEnabled: true,
    });
    expect(mathWithTools.tier).toBe('amber');
    expect(mathWithTools.recommendCleanWorker).toBe(true);
  });

  it('re-ranks peer provider to tier 0 in buildDynamicChain when red tier penalizes anthropic', () => {
    const candidates = [
      { provider: 'claude-code', model: 'claude-opus-5-6', quality: 0.96, qualityKnown: true, costPer1MIn: 5, costPer1MOut: 25, latencyMs: 12000, supportsTools: true, contextWindow: 200000 },
      { provider: 'openai-codex', model: 'gpt-6.3-astra', quality: 0.95, qualityKnown: true, costPer1MIn: 5, costPer1MOut: 20, latencyMs: 6000, supportsTools: true, contextWindow: 200000 },
    ];
    const risk = scoreClassifierRisk({
      prompt: 'Fit L(K, H) = E + A*K^-a + B*H^-b subject to C = 6*K*H for C in [1e18, 1e24].',
    });
    const chain = buildDynamicChain({
      intent: { stake: 'high', verifiability: 'mechanical', classifierRisk: risk },
      candidates,
      policy: { lambda: 0.3 },
      hint: { provider: 'claude-code', model: 'claude-opus-5-6' },
    });
    expect(chain[0].provider).toBe('openai-codex');
    expect(chain[1].provider).toBe('claude-code');
  });
});
