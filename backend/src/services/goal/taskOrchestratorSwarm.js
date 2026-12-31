/**
 * taskOrchestratorSwarm.js — swarm execution helpers for TaskOrchestrator:
 *   - Golden reference slice gating (large_scale_fanout mode)
 *   - Per-task Git worktree provisioning & merge-forward reconciliation
 *   - Sprint contract / reference-slice prompt formatting & clean-context fix helpers
 */

import GoalModel from '../../models/GoalModel.js';
import TaskModel from '../../models/TaskModel.js';
import { broadcastToUser, RealtimeEvents } from '../../utils/realtimeSync.js';
import {
  buildSprintContract,
  formatSprintContractPrompt,
} from '../orchestrator/swarm/sprintContract.js';
import {
  detectGitRepo,
  provisionWorkerWorktree,
  reconcileWorktrees,
  removeWorkerWorktree,
  runDeterministicGate,
} from '../orchestrator/swarm/worktreeIsolation.js';
import {
  buildInventoryGraph,
  evaluateReferenceSliceGate,
  formatReferenceSliceContext,
  buildFollowUpTasks,
} from '../orchestrator/swarm/largeScaleFanout.js';

export async function prepareGoalSwarmExecution(goalId, userId, tasks) {
  const goalWorldState = (typeof GoalModel.getWorldState === 'function'
    ? await GoalModel.getWorldState(goalId).catch(() => ({}))
    : {}) || {};
  const swarmConfig = goalWorldState.swarmConfig || {};

  const refGate = evaluateReferenceSliceGate({
    tasks,
    swarmConfig,
    referenceSliceState: goalWorldState.referenceSlice || null,
  });

  if (refGate.gated && refGate.stage === 'awaiting_approval') {
    console.log(`[TaskOrchestrator] Goal ${goalId} awaiting approval of golden reference slice "${refGate.referenceTaskTitle}"`);
    if (typeof GoalModel.updateWorldState === 'function') {
      await GoalModel.updateWorldState(goalId, {
        ...goalWorldState,
        referenceSlice: {
          ...(goalWorldState.referenceSlice || {}),
          taskId: refGate.referenceTaskId,
          title: refGate.referenceTaskTitle,
          approved: false,
          awaitingApproval: true,
          needsInput: refGate.needsInput,
        },
      }).catch(() => {});
    }
    await GoalModel.updateStatus(goalId, 'needs_review');
    broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, {
      id: goalId,
      status: 'needs_review',
      needsInput: refGate.needsInput,
    });
    return { pausedForApproval: true, swarmConfig, allowedByRefGate: null, isolatedRepoRoot: null };
  }

  const allowedByRefGate = Array.isArray(refGate.allowedTaskIds) ? new Set(refGate.allowedTaskIds) : null;
  const isolatedRepoRoot = swarmConfig.isolateWorktrees === true && swarmConfig.repoRoot
    ? detectGitRepo(swarmConfig.repoRoot)
    : null;

  return { pausedForApproval: false, swarmConfig, allowedByRefGate, isolatedRepoRoot };
}

export function provisionWaveWorktrees(isolatedRepoRoot, tasks, swarmConfig = {}) {
  const map = new Map();
  if (!isolatedRepoRoot) return map;
  for (const task of tasks) {
    try {
      map.set(task.id, provisionWorkerWorktree({
        repoRoot: isolatedRepoRoot,
        slug: task.title || task.id,
        baseRef: swarmConfig.baseRef || 'HEAD',
      }));
    } catch (wtErr) {
      console.warn(`[TaskOrchestrator] Could not provision worktree for task ${task.id}: ${wtErr.message}`);
    }
  }
  return map;
}

export function cleanupFailedWorktree(isolatedRepoRoot, worktree) {
  if (!isolatedRepoRoot || !worktree) return;
  removeWorkerWorktree(isolatedRepoRoot, worktree.path, {
    branch: worktree.branch,
    force: true,
    deleteBranch: false,
  });
}

export async function reconcileWaveWorktrees(goalId, repoRoot, workers, swarmConfig = {}, orderIndex = 0) {
  if (!repoRoot || !Array.isArray(workers) || workers.length === 0) return null;
  try {
    const reconciliation = await reconcileWorktrees({
      repoRoot,
      workers,
      gateCommands: Array.isArray(swarmConfig.gateCommands) ? swarmConfig.gateCommands : [],
      cleanupMerged: true,
    });

    const followUps = buildFollowUpTasks(reconciliation, [], { baseOrderIndex: (Number(orderIndex) || 0) + 100 });
    if (followUps.length > 0 && typeof TaskModel.create === 'function') {
      for (const fu of followUps) {
        await TaskModel.create(goalId, fu.title, fu.description, ['general'], fu.dependencies || [], fu.orderIndex).catch(() => {});
      }
    }

    if (typeof GoalModel.getWorldState === 'function' && typeof GoalModel.updateWorldState === 'function') {
      const ws = (await GoalModel.getWorldState(goalId).catch(() => ({}))) || {};
      const allTasks = typeof TaskModel.findByGoalId === 'function' ? await TaskModel.findByGoalId(goalId).catch(() => []) : [];
      let inventoryGraph = ws.inventoryGraph;
      if (allTasks.length > 0) {
        try {
          inventoryGraph = buildInventoryGraph(allTasks.map((t) => ({ id: t.id, title: t.title, dependencies: t.dependencies || [], status: t.status })));
        } catch { /* keep previous graph */ }
      }
      await GoalModel.updateWorldState(goalId, {
        ...ws,
        ...(inventoryGraph ? { inventoryGraph } : {}),
        lastReconciliation: {
          mergedCount: reconciliation.mergedCount,
          followUpCount: followUps.length,
          timestamp: new Date().toISOString(),
        },
      }).catch(() => {});
    }
    return reconciliation;
  } catch (err) {
    console.warn(`[TaskOrchestrator] Wave worktree reconciliation failed for goal ${goalId}: ${err.message}`);
    return null;
  }
}

export async function buildTaskSwarmBriefContext(task, execOptions = null) {
  const worldState = (await GoalModel.getWorldState(task.goal_id)) || {};
  const goalRecord = typeof GoalModel.findOne === 'function' ? await GoalModel.findOne(task.goal_id).catch(() => null) : null;
  const swarmConfig = execOptions?.swarmConfig || worldState.swarmConfig || {};
  const sprintContract = buildSprintContract({ goal: goalRecord ? { ...goalRecord, world_state: worldState } : null, task });
  const workOpts = {
    ...(execOptions?.worktree?.path ? { workspaceRoot: execOptions.worktree.path } : {}),
    ...(swarmConfig?.cleanContextFix || swarmConfig?.critiqueMode === 'cross_model_critic' ? { cleanContextFix: true } : {}),
    ...(swarmConfig?.critiqueMode === 'large_scale_fanout' ? { mergeForwardMode: true, gateCommands: swarmConfig.gateCommands || [] } : {}),
    ...(sprintContract ? { sprintContract } : {}),
  };
  return {
    reviewerFeedback: worldState.reviewerFeedback,
    briefExtra: {
      sprintContract,
      referenceSlice: worldState.referenceSlice?.approved ? worldState.referenceSlice : null,
      worktree: execOptions?.worktree || null,
    },
    workOpts,
  };
}

export function formatSwarmPromptSections(extra) {
  const chunks = [];
  if (extra?.worktree?.path) {
    chunks.push(`ISOLATED GIT WORKTREE:\nDirectory: ${extra.worktree.path}\nBranch: ${extra.worktree.branch}\nMake all edits inside this isolated worktree.`);
  }
  const contractBlock = extra?.sprintContract ? formatSprintContractPrompt(extra.sprintContract) : '';
  if (contractBlock) chunks.push(contractBlock);
  const refBlock = extra?.referenceSlice ? formatReferenceSliceContext(extra.referenceSlice) : '';
  if (refBlock) chunks.push(refBlock);
  return chunks.join('\n\n');
}

export async function evaluateMergeForwardGate(workOpts, signal) {
  const gateCmds = Array.isArray(workOpts?.gateCommands) ? workOpts.gateCommands : [];
  if (!workOpts?.workspaceRoot || gateCmds.length === 0) {
    return { rejected: false };
  }
  const gate = await runDeterministicGate(workOpts.workspaceRoot, { commands: gateCmds, signal });
  if (gate.passed) return { rejected: false };
  const failSummary = gate.results
    .filter((r) => !r.ok)
    .map((r) => `${r.command}: ${r.stderr || r.stdout || `exit ${r.code}`}`)
    .join('\n');
  return {
    rejected: true,
    code: 'DETERMINISTIC_GATE_FAILED',
    feedback: (failSummary || 'Deterministic gate failed.').slice(0, 1500),
  };
}
