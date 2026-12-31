import { describe, it, expect, vi } from 'vitest';
import { runCrossModelCritic, runCompetingHypotheses } from './critiqueModes.js';
import {
  buildInventoryGraph,
  computeCoverage,
  evaluateReferenceSliceGate,
  formatReferenceSliceContext,
  buildFollowUpTasks,
} from './largeScaleFanout.js';

describe('critiqueModes', () => {
  it('cross_model_critic runs clean-context fix pass on blocking defects and passes on re-verification', async () => {
    let criticCalls = 0;
    const spawnCalls = [];

    const spawnSubagent = vi.fn(async (opts) => {
      spawnCalls.push(opts);
      if (opts.role === 'critic') {
        criticCalls += 1;
        const passed = criticCalls >= 2;
        return {
          success: true,
          subagentId: `critic-${criticCalls}`,
          provider: 'openai',
          model: 'gpt-5.4',
          family: 'openai',
          crossFamily: true,
          done: Promise.resolve({
            subagentId: `critic-${criticCalls}`,
            status: 'completed',
            provider: 'openai',
            model: 'gpt-5.4',
            family: 'openai',
            crossFamily: true,
            toolsUsed: ['read_file', 'execute_shell_command'],
            toolCallCount: 3,
            verdict: passed
              ? { verdict: 'pass', passed: true, score: 96, blockingDefects: [], warnings: [], verifiedChecks: ['vitest'], summary: 'Verified clean.' }
              : { verdict: 'fail', passed: false, score: 45, blockingDefects: [{ file: 'src/x.js', line: 12, issue: 'Missing error check', fix: 'Return 400' }], warnings: [], verifiedChecks: ['vitest'], summary: 'Missing error check' },
          }),
        };
      }
      return {
        success: true,
        subagentId: 'fix-1',
        done: Promise.resolve({
          subagentId: 'fix-1',
          status: 'completed',
          toolsUsed: ['read_file', 'edit_file'],
          output: 'Added 400 validation in src/x.js:12 and ran vitest.',
        }),
      };
    });

    const result = await runCrossModelCritic({
      userId: 'u1',
      conversationId: 'c1',
      objective: 'Harden src/x.js input validation',
      targetPaths: ['src/x.js'],
      workspacePath: '/repo',
      acceptanceCriteria: ['Invalid input returns 400'],
      autoFix: true,
      maxFixRounds: 2,
      parentProvider: 'anthropic',
      parentModel: 'claude-opus-5',
    }, { spawnSubagent, runDeterministicGate: vi.fn(async () => ({ passed: true, skipped: true, results: [] })) });

    expect(result.success).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.rounds).toHaveLength(2);
    expect(result.fixHistory).toHaveLength(1);
    expect(spawnCalls.map((c) => c.role)).toEqual(['critic', 'worker', 'critic']);
    expect(spawnCalls[1].task).toContain('CLEAN-CONTEXT FIX PASS');
    expect(spawnCalls[1].task).toContain('src/x.js:12');
  });

  it('cross_model_critic blocks pass when deterministic gate fails', async () => {
    const spawnSubagent = vi.fn(async () => ({
      success: true,
      subagentId: 'c1',
      provider: 'openai',
      model: 'gpt-5.4',
      crossFamily: true,
      done: Promise.resolve({
        status: 'completed',
        verdict: { verdict: 'pass', passed: true, score: 95, blockingDefects: [], warnings: [], verifiedChecks: [], summary: 'Looks fine' },
      }),
    }));

    const result = await runCrossModelCritic({
      userId: 'u1',
      objective: 'Build feature',
      workspacePath: '/repo',
      gateCommands: ['npm test'],
      autoFix: false,
    }, {
      spawnSubagent,
      runDeterministicGate: vi.fn(async () => ({
        passed: false,
        skipped: false,
        results: [{ command: 'npm test', ok: false, code: 1, stdout: '', stderr: '1 test failed' }],
      })),
    });

    expect(result.passed).toBe(false);
    expect(result.verdict).toBe('fail');
  });

  it('competing_hypotheses fans out parallel explorers and reconciles with cross-family critic', async () => {
    const spawned = [];
    const spawnSubagent = vi.fn(async (opts) => {
      const id = `${opts.role}-${spawned.length + 1}`;
      spawned.push({ id, ...opts });
      return {
        success: true,
        subagentId: id,
        provider: opts.role === 'critic' ? 'openai' : 'gemini',
        model: opts.role === 'critic' ? 'gpt-5.4' : 'gemini-2.5-flash',
        crossFamily: opts.role === 'critic',
        done: Promise.resolve({
          subagentId: id,
          status: 'completed',
          provider: opts.role === 'critic' ? 'openai' : 'gemini',
          model: opts.role === 'critic' ? 'gpt-5.4' : 'gemini-2.5-flash',
          crossFamily: opts.role === 'critic',
          toolsUsed: ['read_file'],
          output: opts.role === 'critic' ? 'Hypothesis 2 confirmed by code.' : `Evidence for ${opts.title}`,
          verdict: opts.role === 'critic'
            ? { verdict: 'pass', passed: true, score: 92, blockingDefects: [], warnings: [], verifiedChecks: ['read_file'], summary: 'Hypothesis 2 wins.' }
            : null,
        }),
      };
    });

    const waitSubagents = vi.fn(async ({ subagentIds }) => ({
      success: true,
      results: subagentIds.map((id) => ({
        subagentId: id,
        status: 'completed',
        model: 'gemini-2.5-flash',
        toolsUsed: ['read_file', 'grep_files'],
        output: `Distilled evidence from ${id}`,
      })),
    }));

    const res = await runCompetingHypotheses({
      userId: 'u1',
      problem: 'Intermittent race on shutdown',
      hypotheses: ['Timer leak in worker pool', 'Double-close on SQLite handle', 'IPC event reorder'],
      parentProvider: 'anthropic',
      parentModel: 'claude-opus-5',
    }, { spawnSubagent, waitSubagents });

    expect(res.success).toBe(true);
    expect(res.investigations).toHaveLength(3);
    expect(res.crossFamily).toBe(true);
    expect(res.synthesis.verdict.summary).toBe('Hypothesis 2 wins.');
    expect(spawned.filter((s) => s.role === 'explorer')).toHaveLength(3);
    expect(spawned.filter((s) => s.role === 'critic')).toHaveLength(1);
    expect(spawned[3].task).toContain('Distilled evidence from explorer-1');
  });
});

describe('largeScaleFanout (Anshu / Cursor mode)', () => {
  it('computes topological waves, objective coverage, and detects cycles', () => {
    const graph = buildInventoryGraph([
      { id: 't1', title: 'Core engine', dependencies: [], status: 'completed', isReferenceSlice: true },
      { id: 't2', title: 'Zone A', dependencies: ['Core engine'], status: 'completed' },
      { id: 't3', title: 'Zone B', dependencies: ['t1'], status: 'pending' },
      { id: 't4', title: 'Final integration', dependencies: ['t2', 't3'], status: 'pending' },
    ]);

    expect(graph.waves).toEqual([['t1'], ['t2', 't3'], ['t4']]);
    expect(graph.coverage).toMatchObject({ total: 4, completed: 2, pending: 2, coveragePercent: 50 });

    expect(() => buildInventoryGraph([
      { id: 'a', title: 'A', dependencies: ['b'] },
      { id: 'b', title: 'B', dependencies: ['a'] },
    ])).toThrow(/cycle/i);
  });

  it('enforces golden reference slice build -> human approval -> fan-out', () => {
    const tasks = [
      { id: 'ref', title: 'Littleroot Town slice', status: 'pending', is_reference_slice: true },
      { id: 'u2', title: 'Route 101', status: 'pending' },
      { id: 'u3', title: 'Oldale Town', status: 'pending' },
    ];
    const swarmConfig = { critiqueMode: 'large_scale_fanout', referenceSliceTaskId: 'ref', referenceSliceApproved: false };

    const step1 = evaluateReferenceSliceGate({ tasks, swarmConfig });
    expect(step1.gated).toBe(true);
    expect(step1.stage).toBe('building_reference');
    expect(step1.allowedTaskIds).toEqual(['ref']);

    tasks[0].status = 'completed';
    const step2 = evaluateReferenceSliceGate({ tasks, swarmConfig });
    expect(step2.gated).toBe(true);
    expect(step2.stage).toBe('awaiting_approval');
    expect(step2.needsInput.what).toContain('Littleroot Town slice');

    const step3 = evaluateReferenceSliceGate({
      tasks,
      swarmConfig: { ...swarmConfig, referenceSliceApproved: true },
      referenceSliceState: { approved: true, summary: 'Matches 3D shader spec', files: ['src/littleroot.ts'] },
    });
    expect(step3.gated).toBe(false);
    expect(step3.stage).toBe('approved');
    expect(formatReferenceSliceContext({ summary: 'Matches 3D shader spec', files: ['src/littleroot.ts'] }))
      .toContain('src/littleroot.ts');
  });

  it('converts reconciliation conflicts, gate failures, and post-merge findings into async follow-up tasks', () => {
    const followUps = buildFollowUpTasks(
      {
        followUpCandidates: [
          { type: 'merge_conflict', workerId: 't2', branch: 'swarm/t2', worktreePath: '/wt/t2', conflictFiles: ['src/a.js'] },
          { type: 'gate_failure', workerId: 't3', branch: 'swarm/t3', worktreePath: '/wt/t3', reason: 'vitest failed' },
        ],
      },
      [{ file: 'src/ui.js', line: 44, issue: 'Simplify duplicate helper', fix: 'Extract helper' }],
      { baseOrderIndex: 20 },
    );

    expect(followUps).toHaveLength(3);
    expect(followUps.map((f) => f.kind)).toEqual(['merge_conflict', 'gate_failure', 'polish']);
    expect(followUps[0].description).toContain('src/a.js');
    expect(followUps[1].description).toContain('vitest failed');
    expect(followUps[2].orderIndex).toBe(21);
    expect(computeCoverage([{ status: 'completed' }], followUps).followUpsPending).toBe(3);
  });
});
