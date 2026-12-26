import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockUpdateLoopStatus = vi.fn().mockResolvedValue();
const mockUpdateStatus = vi.fn().mockResolvedValue();
const mockFindById = vi.fn();
const mockGetWorldState = vi.fn().mockResolvedValue({});
const mockUpdateWorldState = vi.fn().mockResolvedValue();
const mockEvaluateGoal = vi.fn();

vi.mock('../../models/database/index.js', () => ({ default: { run: vi.fn((_s, _p, cb) => cb?.(null)) } }));

vi.mock('../../models/GoalModel.js', () => ({
  default: new Proxy({
    findById: mockFindById,
    updateLoopStatus: mockUpdateLoopStatus,
    updateStatus: mockUpdateStatus,
    getWorldState: mockGetWorldState,
    updateWorldState: mockUpdateWorldState,
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'string') return vi.fn().mockResolvedValue();
      return undefined;
    },
  }),
}));

const mockFindByGoalId = vi.fn();

vi.mock('../../models/TaskModel.js', () => ({
  default: {
    findByGoalId: mockFindByGoalId,
    updateStatus: vi.fn().mockResolvedValue(),
    recordPlan: vi.fn().mockResolvedValue(),
  },
}));

vi.mock('../../models/GoalIterationModel.js', () => ({
  default: {
    create: vi.fn().mockResolvedValue(1),
    setReplannedTasks: vi.fn().mockResolvedValue(),
    findByGoalId: vi.fn().mockResolvedValue([]),
    prune: vi.fn().mockResolvedValue(),
  },
}));

vi.mock('./GoalEvaluator.js', () => ({
  default: {
    evaluateGoal: mockEvaluateGoal,
  },
}));

vi.mock('../../utils/realtimeSync.js', () => ({
  broadcastToUser: vi.fn(),
  RealtimeEvents: {
    GOAL_LOOP_START: 'goal:loop:start',
    GOAL_ITERATION_START: 'goal:iter:start',
    GOAL_ITERATION_EVAL: 'goal:iter:eval',
    GOAL_ITERATION_REPLAN: 'goal:iter:replan',
    GOAL_ITERATION_END: 'goal:iter:end',
    GOAL_LOOP_ERROR: 'goal:loop:error',
    GOAL_VALIDATED: 'goal:validated',
  },
}));

const { taskOrchestratorAutonomousMethods } = await import('./TaskOrchestratorAutonomous.js');

function createHost() {
  return {
    ...taskOrchestratorAutonomousMethods,
    runningGoals: new Map(),
    _getGoalSignal: () => new AbortController().signal,
    _isCancellation: () => false,
    _clearNeedsInput: vi.fn().mockResolvedValue(),
    _releaseProviderFailures: vi.fn().mockResolvedValue(),
    _tasksNeedingInput: vi.fn().mockReturnValue([]),
    _taskProviderFailure: vi.fn().mockReturnValue(null),
    _restoreBestTaskSnapshot: vi.fn().mockResolvedValue(),
    _resolveResumeState: vi.fn().mockResolvedValue({ startIteration: 1, bestScore: 0, bestIteration: 0, bestTaskSnapshot: null }),
    _sendGoalFailureToChat: vi.fn().mockResolvedValue(),
    _sendGoalResultsToChat: vi.fn().mockResolvedValue(),
    handleGoalError: vi.fn().mockResolvedValue(),
    executeGoalTasks: vi.fn().mockResolvedValue({ completed: 0, failed: 1 }),
  };
}

describe('TaskOrchestratorAutonomous — identical_replan strategy mutation & fast escalation', () => {
  let host;

  beforeEach(() => {
    vi.clearAllMocks();
    host = createHost();
    mockFindByGoalId.mockResolvedValue([
      { id: 't1', title: 'Fetch data', description: 'Pull bookmarks', status: 'failed', error: 'missing token' },
    ]);
    mockFindById.mockResolvedValue({
      id: 'g1',
      user_id: 'u1',
      title: 'Test Goal',
      description: 'Test Desc',
      success_criteria: ['done'],
      max_iterations: 6,
      pass_threshold: 80,
      status: 'executing',
    });
    mockEvaluateGoal.mockResolvedValue({
      passed: false,
      scores: { overall: 20 },
      feedback: 'OAuth token missing for X API',
      taskEvaluations: [{ taskId: 't1', score: 20, feedback: 'missing token' }],
    });
  });

  it('forces one strategy mutation on the first identical replan and escalates immediately with a blocker', async () => {
    const samePlan = [{ id: 't1', title: 'Fetch data', description: 'Pull bookmarks' }];
    const replanCalls = [];

    host._replanFailedTasks = vi.fn(async (_gid, _ev, _uid, _p, _m, ctx) => {
      replanCalls.push({ iter: ctx.currentIteration, forceMutation: Boolean(ctx.forceMutation) });
      if (ctx.forceMutation) {
        return { blocked: true, blocker: 'Missing X OAuth token' };
      }
      return samePlan;
    });

    const result = await host.executeGoalAutonomous('g1', 'u1', { maxIterations: 6 });

    expect(result).toMatchObject({
      goalId: 'g1',
      status: 'stuck',
      iteration: 2,
      reason: 'identical_replan',
      blocker: 'Missing X OAuth token',
    });
    expect(replanCalls).toEqual([
      { iter: 1, forceMutation: false },
      { iter: 2, forceMutation: false },
      { iter: 2, forceMutation: true },
    ]);
  });

  it('continues when forced strategy mutation yields a genuinely different plan', async () => {
    const planA = [{ id: 't1', title: 'Fetch data', description: 'Pull bookmarks via v1' }];
    const planB = [{ id: 't1', title: 'Fetch data', description: 'Pull bookmarks via RSS export' }];
    let execCount = 0;

    host.executeGoalTasks = vi.fn(async () => {
      execCount++;
      if (execCount >= 3) {
        mockFindByGoalId.mockResolvedValue([
          { id: 't1', title: 'Fetch data', description: 'Pull bookmarks via RSS export', status: 'completed', output: '{"content":"ok"}' },
        ]);
      }
      return { completed: execCount >= 3 ? 1 : 0, failed: execCount >= 3 ? 0 : 1 };
    });
    mockEvaluateGoal
      .mockResolvedValueOnce({ passed: false, scores: { overall: 20 }, feedback: 'v1 failed', taskEvaluations: [] })
      .mockResolvedValueOnce({ passed: false, scores: { overall: 20 }, feedback: 'v1 failed again', taskEvaluations: [] })
      .mockResolvedValueOnce({
        passed: true,
        scores: { overall: 95 },
        feedback: 'passed via RSS',
        taskEvaluations: [{ taskId: 't1', score: 95, criteriaMet: { done: true } }],
      });

    host._replanFailedTasks = vi.fn(async (_gid, _ev, _uid, _p, _m, ctx) => (
      ctx.forceMutation ? planB : planA
    ));

    const result = await host.executeGoalAutonomous('g1', 'u1', { maxIterations: 6 });
    expect(result).toMatchObject({ goalId: 'g1', status: 'completed', iteration: 3 });
  });
});
