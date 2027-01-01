import { describe, it, expect } from 'vitest';
import { applyCleanRoomContext } from './cleanRoomContext.js';

describe('cleanRoomContext', () => {
  it('strips overlapping ML skill entries and blocks when clean-room isolation triggers', () => {
    const systemPrompt = [
      'You are an engineering assistant.',
      '<available-skills>',
      '- code-review: Reviews code for bugs.',
      '- frontier-ml-systems: Frontier pretraining and scaling workflows.',
      '</available-skills>',
      '<skill name="frontier-ml-systems">',
      'Run Chinchilla scaling sweeps.',
      '</skill>',
    ].join('\n');

    const res = applyCleanRoomContext({
      systemPrompt,
      activeSkills: [{ name: 'code-review' }, { name: 'frontier-ml-systems' }],
      prompt: 'Write a clean C++17 CRC32 header parser.',
      toolsEnabled: true,
    });

    expect(res.cleanRoomApplied).toBe(true);
    expect(res.strippedSkills).toEqual(['frontier-ml-systems']);
    expect(res.activeSkills.map((s) => s.name)).toEqual(['code-review']);
    expect(res.systemPrompt).not.toContain('frontier-ml-systems');
    expect(res.systemPrompt).toContain('code-review');
  });

  it('leaves unrelated skills untouched on green coding prompts', () => {
    const res = applyCleanRoomContext({
      systemPrompt: 'Base prompt\n- code-review: Reviews code.',
      activeSkills: [{ name: 'code-review' }],
      prompt: 'Write a JavaScript helper to format dates.',
      toolsEnabled: true,
    });
    expect(res.cleanRoomApplied).toBe(false);
    expect(res.strippedSkills).toEqual([]);
    expect(res.systemPrompt).toContain('code-review');
  });
});
