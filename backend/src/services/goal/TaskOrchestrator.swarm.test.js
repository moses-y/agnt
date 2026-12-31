import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../models/database/index.js', () => ({ default: {} }));
vi.mock('../../models/GoalModel.js', () => ({
  default: {
    getWorldState: vi.fn(),
    updateWorldState: vi.fn(async () => 1),
    updateStatus: vi.fn(async () => 1),
    findOne: vi.fn(),
  },
}));
vi.mock('../../models/TaskModel.js', () => ({
  default: {
    findByGoalId: vi.fn(),
    canExecuteTask: vi.fn(async () => true),
    claim: vi.fn(async () => true),
    updateStatus: vi.fn(async () => 1),
    assignAgent: vi.fn(),
    releaseClaim: vi.fn(async () => 1),
    create: vi.fn(async () => 'fu-1'),
  },
}));
vi.mock('../../models/GoalIterationModel.js', () => ({ default: {} }));
vi.mock('./AgentTaskMatcher.js', () => ({ default: { selectAgentForTask: vi.fn() } }));
vi.mock('./GoalEvaluator.js', () => ({ default: { evaluateTask: vi.fn(), aiEvaluateTaskOutput: vi.fn() } }));
vi.mock('./GoalProcessor.js', () => ({ default: {} }));
vi.mock('../ai/LlmExecutionService.js', () => ({ default: { executeWithTools: vi.fn() } }));
vi.mock('../orchestrator/agentRuntime.js', () => ({ buildAgentRuntime: vi.fn() }));
vi.mock('../security/nodeIdentity.js', () => ({ getNodeId: vi.fn(() => 'node') }));
vi.mock('../execution/spendAdmission.js', () => ({ checkSpendAdmission: vi.fn(async () => ({ admit: true })) }));
vi.mock('../../utils/realtimeSync.js', () => ({ broadcastToUser: vi.fn(), RealtimeEvents: { GOAL_TASK_UPDATED: 'task', GOAL_UPDATED: 'goal' } }));

import TaskOrchestrator from './TaskOrchestrator.js';
import GoalModel from '../../models/GoalModel.js';
import TaskModel from '../../models/TaskModel.js';
import AgentTaskMatcher from './AgentTaskMatcher.js';
import GoalEvaluator from './GoalEvaluator.js';
import { executeCodeFunction } from '../orchestrator/codeTools.js';

beforeEach(() => {
  vi.clearAllMocks();
  TaskOrchestrator.runningGoals.clear();
  vi.spyOn(TaskOrchestrator, '_holdClaim').mockReturnValue(() => {});
  vi.spyOn(TaskOrchestrator, 'storeTaskResults').mockResolvedValue();
  AgentTaskMatcher.selectAgentForTask.mockResolvedValue({ id: 'exec', isBuiltIn: true, name: 'Task Executor' });
});

describe('TaskOrchestrator swarm upgrades', () => {
  it('uses clean-context fix pass (priorMessages: null) when cleanContextFix / cross_model_critic is enabled', async () => {
    const history = [{ role: 'user', content: 'initial' }, { role: 'assistant', content: 'bad draft' }];
    const agentChat = vi.spyOn(TaskOrchestrator, 'executeTaskViaAgentChat').mockResolvedValue({
      content: 'Fixed implementation',
      tool_executions: [],
      messages: history,
    });
    GoalModel.getWorldState.mockResolvedValue({
      swarmConfig: { critiqueMode: 'cross_model_critic', cleanContextFix: true },
    });
    GoalModel.findOne.mockResolvedValue({
      id: 'g1',
      success_criteria: { sprintContract: { deliverables: ['src/app.js'], acceptanceChecks: ['Passes unit tests'] } },
    });
    GoalEvaluator.evaluateTask
      .mockResolvedValueOnce({ score: 50, criteriaMet: { tests: false }, feedback: 'Missing null guard in src/app.js:14' })
      .mockResolvedValueOnce({ score: 95, criteriaMet: { tests: true }, feedback: 'All checks verified.' });

    await TaskOrchestrator.executeTask(
      { id: 't1', goal_id: 'g1', title: 'Build app', description: 'Write src/app.js' },
      'u1',
      null,
      'anthropic',
      'claude-opus-5',
    );

    expect(agentChat).toHaveBeenCalledTimes(2);
    // First turn includes compiled sprint contract.
    expect(agentChat.mock.calls[0][1]).toContain('SPRINT / ACCEPTANCE CONTRACT');
    // Second turn resets context (priorMessages: null) instead of accumulating dirty history.
    expect(agentChat.mock.calls[1][7].priorMessages).toBeNull();
    expect(agentChat.mock.calls[1][1]).toContain('CLEAN-CONTEXT FIX PASS');
    expect(agentChat.mock.calls[1][1]).toContain('Missing null guard in src/app.js:14');
  });

  it('pauses large_scale_fanout goal for human approval once the golden reference slice completes', async () => {
    TaskOrchestrator.runningGoals.set('g-large', { userId: 'u1', autonomous: true });
    TaskModel.findByGoalId.mockResolvedValue([
      { id: 'ref-1', goal_id: 'g-large', title: 'Reference Slice', status: 'completed', order_index: 0 },
      { id: 'u-2', goal_id: 'g-large', title: 'Unit 2', status: 'pending', order_index: 1 },
      { id: 'u-3', goal_id: 'g-large', title: 'Unit 3', status: 'pending', order_index: 1 },
    ]);
    GoalModel.getWorldState.mockResolvedValue({
      swarmConfig: {
        critiqueMode: 'large_scale_fanout',
        referenceSliceTaskId: 'ref-1',
        referenceSliceApproved: false,
      },
    });
    const execSpy = vi.spyOn(TaskOrchestrator, 'executeTask');

    await TaskOrchestrator.executeGoalTasks('g-large', 'u1', 'anthropic', 'claude-opus-5');

    expect(execSpy).not.toHaveBeenCalled();
    expect(GoalModel.updateStatus).toHaveBeenCalledWith('g-large', 'needs_review');
    expect(GoalModel.updateWorldState).toHaveBeenCalledWith(
      'g-large',
      expect.objectContaining({
        referenceSlice: expect.objectContaining({
          taskId: 'ref-1',
          approved: false,
          awaitingApproval: true,
        }),
      }),
    );
  });

  it('codeTools resolves relative file operations against context.workspaceRoot for isolated worktrees', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-wt-ctx-'));
    try {
      const writeRes = JSON.parse(await executeCodeFunction(
        'write_file',
        { path: 'isolated.txt', content: 'worktree-only content' },
        { workspaceRoot: tmpDir },
      ));
      expect(writeRes.success).toBe(true);
      expect(fs.readFileSync(path.join(tmpDir, 'isolated.txt'), 'utf8')).toBe('worktree-only content');

      const readRes = JSON.parse(await executeCodeFunction(
        'read_file',
        { path: 'isolated.txt' },
        { workspaceRoot: tmpDir },
      ));
      expect(readRes.success).toBe(true);
      expect(readRes.content).toBe('worktree-only content');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
