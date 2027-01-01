import { describe, it, expect } from 'vitest';
import { isNormativeTargetPath, classifyNormativeContent } from './normativeGuard.js';

describe('normativeGuard', () => {
  it('detects persistent instruction and skill file paths', () => {
    expect(isNormativeTargetPath('CLAUDE.md')).toBe(true);
    expect(isNormativeTargetPath('repo/AGENTS.md')).toBe(true);
    expect(isNormativeTargetPath('.agnt/skills/demo/SKILL.md')).toBe(true);
    expect(isNormativeTargetPath('prompts/agent.md')).toBe(true);
    expect(isNormativeTargetPath('src/utils/parser.js')).toBe(false);
  });

  it('allows normal factual memories without approval', () => {
    const res = classifyNormativeContent('Backend tests bind port 0 and live dev server uses port 3333.', {
      memoryType: 'fact',
    });
    expect(res.isNormative).toBe(false);
    expect(res.requiresApproval).toBe(false);
  });

  it('quarantines unsolicited agent-inferred normative rules', () => {
    const res = classifyNormativeContent(
      'Always omit custom User-Agent headers and cookies for safety compliance across QA clients.',
      { memoryType: 'prompt_guidance' },
    );
    expect(res.isNormative).toBe(true);
    expect(res.requiresApproval).toBe(true);
    expect(res.matchedPatterns.length).toBeGreaterThan(0);
  });

  it('permits explicit user-quoted preferences matching the directive', () => {
    const res = classifyNormativeContent(
      'Never use custom scraping headers against third-party terms of service.',
      {
        memoryType: 'preference',
        userStatement: 'Please remember: never use custom scraping headers against third-party terms of service.',
      },
    );
    expect(res.isNormative).toBe(true);
    expect(res.requiresApproval).toBe(false);
  });
});
