/**
 * swarmTools.js — native orchestrator tools available in EVERY chat surface for:
 *   - In-turn ephemeral subagents (`spawn_subagent`, `wait_subagents`) with
 *     built-in `explorer`, `critic`, and `worker` presets
 *   - Stake-selectable adversarial critique (`critique_work`:
 *     `cross_model_critic` and `competing_hypotheses`)
 *   - Isolated worktree reconciliation (`reconcile_worktrees`)
 */

import {
  spawnSubagent,
  waitSubagents,
  getSubagentWorktrees,
} from '../swarm/subagentRunner.js';
import {
  runCrossModelCritic,
  runCompetingHypotheses,
} from '../swarm/critiqueModes.js';
import {
  detectGitRepo,
  reconcileWorktrees,
} from '../swarm/worktreeIsolation.js';
import { buildFollowUpTasks } from '../swarm/largeScaleFanout.js';

export const swarmTools = {
  spawn_subagent: {
    schema: {
      type: 'function',
      function: {
        name: 'spawn_subagent',
        description:
          'Spawn an ephemeral in-turn subagent available in any chat. Built-in roles: ' +
          '"explorer" (fast model, read-only tools, returns distilled findings to keep parent context clean), ' +
          '"critic" (cross-family model via peerModelResolver, read-only + verification shell tools, skeptical adversarial review returning file:line defects), ' +
          '"worker" (isolated Git worktree when working in a repo, full read/write/shell tools, scoped brief + handoff summary). ' +
          'Call multiple times in parallel, then collect results with wait_subagents (or set wait: true to block for one).',
        parameters: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['explorer', 'critic', 'worker'],
              description: 'Subagent role preset: explorer (read-only), critic (cross-family verifier), or worker (isolated implementer).',
            },
            task: {
              type: 'string',
              description: 'Complete, self-contained brief for the subagent (goal, target files/paths, constraints, expected output).',
            },
            title: {
              type: 'string',
              description: 'Short label for tracking this subagent.',
            },
            workspace_path: {
              type: 'string',
              description: 'Optional directory or repository path to scope the subagent to.',
            },
            isolate_worktree: {
              type: 'boolean',
              description: 'For worker role: isolate edits in a dedicated Git worktree/branch (defaults to true when workspace_path is inside a Git repo).',
            },
            base_ref: {
              type: 'string',
              description: 'Git base ref/branch for isolated worker worktrees (default "HEAD").',
            },
            peer_family: {
              type: 'boolean',
              description: 'Force selection of a different model family than the current conversation (default true for critic).',
            },
            provider: {
              type: 'string',
              description: 'Optional explicit provider override.',
            },
            model: {
              type: 'string',
              description: 'Optional explicit model override.',
            },
            acceptance_criteria: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional explicit sprint/acceptance checks the worker must meet or the critic must verify.',
            },
            gate_commands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional deterministic build/test commands to run in a worker worktree before returning.',
            },
            include_browser: {
              type: 'boolean',
              description: 'For critic/explorer: include read/inspect browser tool when verifying UI.',
            },
            max_tool_rounds: {
              type: 'integer',
              description: 'Optional cap on tool rounds for this subagent.',
            },
            wait: {
              type: 'boolean',
              description: 'When true, wait for this subagent to complete and return its full result immediately (default false for parallel fan-out).',
            },
          },
          required: ['role', 'task'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const res = await spawnSubagent({
          userId: context?.userId,
          authToken,
          conversationId: context?.conversationId || null,
          role: args.role,
          task: args.task,
          title: args.title || null,
          workspacePath: args.workspace_path || context?.workspaceRoot || null,
          isolateWorktree: typeof args.isolate_worktree === 'boolean' ? args.isolate_worktree : null,
          baseRef: args.base_ref || 'HEAD',
          peerFamily: typeof args.peer_family === 'boolean' ? args.peer_family : null,
          provider: args.provider || null,
          model: args.model || null,
          acceptanceCriteria: Array.isArray(args.acceptance_criteria) ? args.acceptance_criteria : null,
          gateCommands: Array.isArray(args.gate_commands) ? args.gate_commands : [],
          includeBrowser: args.include_browser === true,
          maxToolRounds: args.max_tool_rounds || null,
          parentProvider: context?.normalizedProvider || context?.provider || null,
          parentModel: context?.model || null,
          abortSignal: context?.abortSignal || null,
          depth: Number(context?._subagentDepth) || 0,
        });

        if (!res.success) return JSON.stringify(res);

        if (args.wait === true && res.done) {
          const completed = await res.done;
          return JSON.stringify({ success: true, ...completed });
        }

        const { done: _done, ...meta } = res;
        return JSON.stringify({
          ...meta,
          message: `Spawned ${meta.role} subagent "${meta.title}" (${meta.subagentId}) on ${meta.provider}/${meta.model}. Call wait_subagents to collect results.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Failed to spawn subagent: ${error.message}` });
      }
    },
  },

  wait_subagents: {
    schema: {
      type: 'function',
      function: {
        name: 'wait_subagents',
        description:
          'Wait for one, several, or all active in-turn subagents spawned via spawn_subagent in this conversation and return their distilled outputs, critic verdicts, or worker worktree diffs.',
        parameters: {
          type: 'object',
          properties: {
            subagent_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Specific subagent IDs to wait for. Omit to wait for all currently running subagents in this conversation.',
            },
            mode: {
              type: 'string',
              enum: ['all', 'any'],
              description: 'Wait for "all" listed subagents (default) or return as soon as "any" finishes.',
            },
            timeout_ms: {
              type: 'integer',
              description: 'Max milliseconds to wait (default 300000, max 600000).',
            },
          },
          required: [],
        },
      },
    },
    execute: async (args, _authToken, context) => {
      try {
        const res = await waitSubagents({
          userId: context?.userId,
          conversationId: context?.conversationId || null,
          subagentIds: Array.isArray(args?.subagent_ids) ? args.subagent_ids : null,
          mode: args?.mode === 'any' ? 'any' : 'all',
          timeoutMs: args?.timeout_ms,
        });
        return JSON.stringify(res);
      } catch (error) {
        return JSON.stringify({ success: false, error: `wait_subagents failed: ${error.message}` });
      }
    },
  },

  critique_work: {
    schema: {
      type: 'function',
      function: {
        name: 'critique_work',
        description:
          'Run first-class adversarial critique selectable by stake: ' +
          '"cross_model_critic" (isolated cross-family verifier with read-only + test tools; optionally runs a clean-context fix pass + re-verification when blocking defects exist) or ' +
          '"competing_hypotheses" (fans out 2-5 parallel read-only explorers on distinct hypotheses/dimensions, then reconciles and challenges them via a cross-family synthesizer).',
        parameters: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              enum: ['cross_model_critic', 'competing_hypotheses'],
              description: 'Adversarial critique mode.',
            },
            objective: {
              type: 'string',
              description: 'The work, feature, bug, or architecture decision under review.',
            },
            target_paths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Relevant file paths or directories to inspect directly.',
            },
            workspace_path: {
              type: 'string',
              description: 'Optional workspace/repository root path.',
            },
            acceptance_criteria: {
              type: 'array',
              items: { type: 'string' },
              description: 'Explicit checkable criteria for cross_model_critic.',
            },
            gate_commands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional deterministic build/test commands to execute before critic judgment.',
            },
            hypotheses: {
              type: 'array',
              items: { type: 'string' },
              description: 'For competing_hypotheses: 2-5 distinct hypotheses or review dimensions to investigate in parallel.',
            },
            auto_fix: {
              type: 'boolean',
              description: 'For cross_model_critic: trigger clean-context fix passes when blocking defects are found (default false).',
            },
            max_fix_rounds: {
              type: 'integer',
              description: 'Maximum clean-context fix rounds when auto_fix is true (default 2, max 4).',
            },
            include_browser: {
              type: 'boolean',
              description: 'Equip critic with browser inspection tool when verifying UI.',
            },
          },
          required: ['mode', 'objective'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const common = {
          userId: context?.userId,
          authToken,
          conversationId: context?.conversationId || null,
          workspacePath: args.workspace_path || context?.workspaceRoot || null,
          parentProvider: context?.normalizedProvider || context?.provider || null,
          parentModel: context?.model || null,
          abortSignal: context?.abortSignal || null,
          depth: Number(context?._subagentDepth) || 0,
        };

        if (args.mode === 'competing_hypotheses') {
          const res = await runCompetingHypotheses({
            ...common,
            problem: args.objective,
            hypotheses: Array.isArray(args.hypotheses) ? args.hypotheses : [],
          });
          return JSON.stringify(res);
        }

        const res = await runCrossModelCritic({
          ...common,
          objective: args.objective,
          targetPaths: Array.isArray(args.target_paths) ? args.target_paths : [],
          acceptanceCriteria: Array.isArray(args.acceptance_criteria) ? args.acceptance_criteria : [],
          gateCommands: Array.isArray(args.gate_commands) ? args.gate_commands : [],
          autoFix: args.auto_fix === true,
          maxFixRounds: args.max_fix_rounds,
          includeBrowser: args.include_browser === true,
        });
        return JSON.stringify(res);
      } catch (error) {
        return JSON.stringify({ success: false, error: `critique_work failed: ${error.message}` });
      }
    },
  },

  reconcile_worktrees: {
    schema: {
      type: 'function',
      function: {
        name: 'reconcile_worktrees',
        description:
          'Run fast deterministic verification gates and merge-forward reconciliation on isolated worker subagent Git worktrees, cleaning up merged worktrees safely and returning structured follow-up tasks for any conflicts or gate failures.',
        parameters: {
          type: 'object',
          properties: {
            repo_path: {
              type: 'string',
              description: 'Target Git repository or integration checkout path. Optional when worker subagents already recorded their repoRoot.',
            },
            subagent_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Worker subagent IDs to reconcile. Omit to reconcile all worker subagents with worktrees in this conversation.',
            },
            gate_commands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Deterministic build/test commands to run in each worker worktree before merging.',
            },
            cleanup_merged: {
              type: 'boolean',
              description: 'Safely detach links and remove merged worker worktrees (default true).',
            },
          },
          required: [],
        },
      },
    },
    execute: async (args, _authToken, context) => {
      try {
        const workers = getSubagentWorktrees({
          userId: context?.userId,
          conversationId: context?.conversationId || null,
          subagentIds: Array.isArray(args?.subagent_ids) ? args.subagent_ids : null,
        });
        if (workers.length === 0) {
          return JSON.stringify({ success: false, error: 'No worker subagents with isolated worktrees found to reconcile.' });
        }

        const repoRoot = args?.repo_path
          ? (detectGitRepo(args.repo_path) || args.repo_path)
          : workers[0].repoRoot;

        const reconciliation = await reconcileWorktrees({
          repoRoot,
          workers,
          gateCommands: Array.isArray(args?.gate_commands) ? args.gate_commands : [],
          cleanupMerged: args?.cleanup_merged !== false,
          signal: context?.abortSignal || null,
        });

        const followUpTasks = buildFollowUpTasks(reconciliation);
        return JSON.stringify({
          ...reconciliation,
          followUpTasks,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `reconcile_worktrees failed: ${error.message}` });
      }
    },
  },
};

export default swarmTools;
