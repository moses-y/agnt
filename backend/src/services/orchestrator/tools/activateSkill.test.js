import { describe, it, expect, vi, beforeEach } from 'vitest';

const getSkillContentFor = vi.fn();
const listResourcesFor = vi.fn();
const getSupersededByFor = vi.fn();
const findAll = vi.fn();

vi.mock('../../SkillDiscoveryService.js', () => ({
  default: {
    getSkillContentFor,
    listResourcesFor,
    getSupersededByFor,
  },
}));

vi.mock('../../../models/SkillModel.js', () => ({
  default: { findAll },
}));

vi.mock('../../../libs/agnt2.js', () => ({ default: {} }));
vi.mock('../../agntServices.js', () => ({ serviceFailure: vi.fn(), serverNow: vi.fn() }));
vi.mock('../../agntMail.js', () => ({ sendMail: vi.fn(), defaultInbox: vi.fn(), listInbound: vi.fn() }));

const { communicationTools } = await import('./communicationTools.js');

describe('communicationTools.activate_skill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listResourcesFor.mockResolvedValue({});
    getSupersededByFor.mockResolvedValue([]);
    findAll.mockResolvedValue([]);
  });

  it('activates a skill when invoked with the name fallback alias', async () => {
    getSkillContentFor.mockResolvedValue({
      name: 'frontier-ratchet',
      instructions: '# Frontier Ratchet',
      frontmatter: {},
    });

    const raw = await communicationTools.activate_skill.execute(
      { name: 'frontier-ratchet' },
      null,
      { userId: 'user-1' },
    );
    const parsed = JSON.parse(raw);

    expect(parsed.success).toBe(true);
    expect(parsed.skill_name).toBe('frontier-ratchet');
    expect(parsed.instructions).toBe('# Frontier Ratchet');
    expect(getSkillContentFor).toHaveBeenCalledWith('frontier-ratchet', 'user-1');
  });

  it('omits "undefined" from the error message when no skill name or id is provided', async () => {
    const raw = await communicationTools.activate_skill.execute({}, null, { userId: 'user-1' });
    const parsed = JSON.parse(raw);

    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe('Failed to activate skill: Use skill_name OR skill_id');
    expect(parsed.error).not.toContain('undefined');
  });

  it('rejects combining name alias with skill_id or search', async () => {
    const both = JSON.parse(
      await communicationTools.activate_skill.execute({ name: 'a', skill_id: 'id-1' }, null, { userId: 'user-1' }),
    );
    expect(both.success).toBe(false);
    expect(both.error).toContain('Use skill_name OR skill_id');

    const withSearch = JSON.parse(
      await communicationTools.activate_skill.execute({ name: 'a', search: 'foo' }, null, { userId: 'user-1' }),
    );
    expect(withSearch.success).toBe(false);
    expect(withSearch.error).toContain('Use search alone, or skill_name OR skill_id');
  });
});
