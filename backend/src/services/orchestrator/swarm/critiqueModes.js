/**
 * critiqueModes.js — stake-selectable adversarial critique modes:
 *   1. `cross_model_critic`: isolated cross-family critic with read-only +
 *      verification tools and optional clean-context fix loop.
 *   2. `competing_hypotheses`: 2-5 parallel read-only explorers on distinct
 *      hypotheses/angles challenged and reconciled by a cross-family critic.
 */

import { spawnSubagent, waitSubagents } from './subagentRunner.js';
import { runDeterministicGate } from './worktreeIsolation.js';
import { formatSprintContractPrompt, parseSprintContract } from './sprintContract.js';

const DEFAULT_MAX_FIX_ROUNDS = 2;
const MAX_HYPOTHESES = 5;

function buildCriticBrief({ objective, targetPaths = [], workspacePath = null, acceptanceCriteria = [], gateResult = null, priorRoundSummary = null }) {
  const lines = ['ADVERSARIAL CRITIQUE ASSIGNMENT', `Objective under review:\n${objective}`];
  if (Array.isArray(targetPaths) && targetPaths.length > 0) {
    lines.push('', 'Target files / paths to inspect directly:', ...targetPaths.map((p) => `- ${p}`));
  }
  if (workspacePath) lines.push('', `Workspace / repository path: ${workspacePath}`);
  const contractBlock = formatSprintContractPrompt(parseSprintContract({ acceptanceChecks: acceptanceCriteria }));
  if (contractBlock) lines.push('', contractBlock);
  if (gateResult && !gateResult.skipped) {
    lines.push('', `Deterministic verification gate (${gateResult.passed ? 'PASSED' : 'FAILED'}):`);
    for (const r of gateResult.results || []) {
      lines.push(`- \`${r.command}\`: ${r.ok ? 'PASS' : `FAIL (exit ${r.code})`}`);
      if (!r.ok && (r.stderr || r.stdout)) lines.push(`  output: ${(r.stderr || r.stdout).slice(0, 1200)}`);
    }
  }
  if (priorRoundSummary) lines.push('', `Prior clean-context fix summary (verify directly, do not trust):\n${priorRoundSummary}`);
  lines.push('', 'Inspect the actual files, git diff, and run read-only verification checks directly. Return your verdict JSON.');
  return lines.join('\n');
}

function buildCleanContextFixBrief({ objective, targetPaths = [], acceptanceCriteria = [], blockingDefects = [], criticSummary = '' }) {
  const lines = [
    'CLEAN-CONTEXT FIX PASS',
    'You are starting in a fresh context to fix concrete blocking defects identified by an independent cross-family critic.',
    '',
    `Original objective:\n${objective}`,
  ];
  if (Array.isArray(targetPaths) && targetPaths.length > 0) {
    lines.push('', 'Relevant files / paths:', ...targetPaths.map((p) => `- ${p}`));
  }
  if (Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0) {
    lines.push('', 'Acceptance criteria:', ...acceptanceCriteria.map((c) => `- ${c}`));
  }
  lines.push('', 'BLOCKING DEFECTS TO FIX:');
  if (blockingDefects.length > 0) {
    for (const d of blockingDefects) {
      const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ''}` : 'general';
      lines.push(`- [${loc}] ${d.issue || JSON.stringify(d)}${d.fix ? ` | Suggested fix: ${d.fix}` : ''}`);
    }
  } else if (criticSummary) {
    lines.push(`- ${criticSummary}`);
  }
  lines.push('', 'Read the current files directly, fix every blocking defect cleanly without breaking unrelated behavior, run verification checks, and summarize the exact changes made.');
  return lines.join('\n');
}

async function resolveOutcome(spawned, wait, userId, conversationId) {
  if (spawned.done) return spawned.done;
  const waited = await wait({ userId, conversationId, subagentIds: [spawned.subagentId] });
  return waited.results?.[0] || null;
}

function normalizeCriticVerdict(criticOutcome) {
  if (criticOutcome?.verdict) return criticOutcome.verdict;
  return {
    verdict: 'fail',
    passed: false,
    blockingDefects: criticOutcome?.error
      ? [{ file: '', line: 0, severity: 'blocking', issue: criticOutcome.error }]
      : [],
    warnings: [],
    verifiedChecks: [],
    summary: criticOutcome?.output?.slice(0, 600) || criticOutcome?.error || 'Critic did not return a structured verdict.',
  };
}

function collectFixDefects(verdict, gateResult, gateBlocked) {
  const defects = [...(verdict.blockingDefects || [])];
  if (!gateBlocked) return defects;
  for (const r of (gateResult?.results || []).filter((item) => !item.ok)) {
    defects.push({
      file: '',
      line: 0,
      severity: 'blocking',
      issue: `Deterministic gate failed: ${r.command} (exit ${r.code})`,
      evidence: (r.stderr || r.stdout || '').slice(0, 600),
    });
  }
  return defects;
}

async function runCriticRound(round, ctx, priorFixSummary, deps) {
  const { spawn, wait, runGate } = deps;
  const gateResult = ctx.workspacePath && ctx.gateCommands.length > 0
    ? await runGate(ctx.workspacePath, { commands: ctx.gateCommands, signal: ctx.abortSignal, failFast: false })
    : null;

  const spawned = await spawn(
    {
      userId: ctx.userId,
      authToken: ctx.authToken,
      conversationId: ctx.conversationId,
      role: 'critic',
      title: `Cross-model critic (round ${round})`,
      task: buildCriticBrief({ ...ctx, gateResult, priorRoundSummary: priorFixSummary }),
      workspacePath: ctx.workspacePath,
      peerFamily: true,
      acceptanceCriteria: ctx.acceptanceCriteria,
      includeBrowser: ctx.includeBrowser,
      parentProvider: ctx.parentProvider,
      parentModel: ctx.parentModel,
      abortSignal: ctx.abortSignal,
      depth: ctx.depth,
      allowNested: true,
    },
    deps.runnerDeps || null,
  );
  if (!spawned.success) return { error: spawned.error };

  const criticOutcome = await resolveOutcome(spawned, wait, ctx.userId, ctx.conversationId);
  const verdict = normalizeCriticVerdict(criticOutcome);
  const gateBlocked = Boolean(gateResult && !gateResult.skipped && !gateResult.passed);
  const passed = verdict.passed === true && !gateBlocked;

  return {
    gateBlocked,
    gateResult,
    verdict,
    record: {
      round,
      passed,
      gateResult,
      verdict,
      reviewer: {
        provider: criticOutcome?.provider || spawned.provider,
        model: criticOutcome?.model || spawned.model,
        family: criticOutcome?.family || spawned.family,
        crossFamily: criticOutcome?.crossFamily ?? spawned.crossFamily,
      },
      toolsUsed: criticOutcome?.toolsUsed || [],
      toolCallCount: criticOutcome?.toolCallCount || 0,
    },
  };
}

async function runCleanFixRound(round, ctx, roundResult, deps) {
  const { spawn, wait } = deps;
  const fixDefects = collectFixDefects(roundResult.verdict, roundResult.gateResult, roundResult.gateBlocked);
  const fixSpawn = await spawn(
    {
      userId: ctx.userId,
      authToken: ctx.authToken,
      conversationId: ctx.conversationId,
      role: 'worker',
      title: `Clean-context fix (round ${round})`,
      task: buildCleanContextFixBrief({
        objective: ctx.objective,
        targetPaths: ctx.targetPaths,
        acceptanceCriteria: ctx.acceptanceCriteria,
        blockingDefects: fixDefects,
        criticSummary: roundResult.verdict.summary,
      }),
      workspacePath: ctx.workspacePath,
      isolateWorktree: ctx.isolateFixWorktree,
      acceptanceCriteria: ctx.acceptanceCriteria,
      parentProvider: ctx.parentProvider,
      parentModel: ctx.parentModel,
      abortSignal: ctx.abortSignal,
      depth: ctx.depth,
      allowNested: true,
    },
    deps.runnerDeps || null,
  );
  if (!fixSpawn.success) return { ok: false, entry: { round, status: 'failed', error: fixSpawn.error } };

  const fixOutcome = await resolveOutcome(fixSpawn, wait, ctx.userId, ctx.conversationId);
  const summary = fixOutcome?.output || fixOutcome?.error || '';
  return {
    ok: true,
    summary,
    entry: {
      round,
      subagentId: fixSpawn.subagentId,
      status: fixOutcome?.status || 'failed',
      toolsUsed: fixOutcome?.toolsUsed || [],
      worktree: fixOutcome?.worktree || null,
      summary: summary.slice(0, 1200),
    },
  };
}

export async function runCrossModelCritic(options = {}, injected = {}) {
  const ctx = {
    userId: options.userId,
    authToken: options.authToken || null,
    conversationId: options.conversationId || null,
    objective: options.objective,
    targetPaths: Array.isArray(options.targetPaths) ? options.targetPaths : [],
    workspacePath: options.workspacePath || null,
    acceptanceCriteria: Array.isArray(options.acceptanceCriteria) ? options.acceptanceCriteria : [],
    gateCommands: Array.isArray(options.gateCommands) ? options.gateCommands : [],
    isolateFixWorktree: options.isolateFixWorktree === true,
    includeBrowser: options.includeBrowser === true,
    parentProvider: options.parentProvider || null,
    parentModel: options.parentModel || null,
    abortSignal: options.abortSignal || null,
    depth: Number(options.depth) || 0,
  };
  const deps = {
    spawn: injected.spawnSubagent || spawnSubagent,
    wait: injected.waitSubagents || waitSubagents,
    runGate: injected.runDeterministicGate || runDeterministicGate,
    runnerDeps: injected.runnerDeps || null,
  };

  const maxFixes = options.autoFix === true
    ? Math.max(0, Math.min(Number(options.maxFixRounds) || DEFAULT_MAX_FIX_ROUNDS, 4))
    : 0;
  const rounds = [];
  const fixHistory = [];
  let priorFixSummary = null;

  for (let round = 1; round <= maxFixes + 1; round += 1) {
    const res = await runCriticRound(round, ctx, priorFixSummary, deps);
    if (res.error) return { success: false, mode: 'cross_model_critic', error: res.error, rounds, fixHistory };
    rounds.push(res.record);

    if (res.record.passed || round > maxFixes) {
      return {
        success: true,
        mode: 'cross_model_critic',
        passed: res.record.passed,
        verdict: res.record.passed ? 'pass' : 'fail',
        rounds,
        fixHistory,
        finalCritique: res.record,
      };
    }

    const fix = await runCleanFixRound(round, ctx, res, deps);
    fixHistory.push(fix.entry);
    if (!fix.ok) break;
    priorFixSummary = fix.summary;
  }

  const last = rounds[rounds.length - 1] || null;
  return {
    success: true,
    mode: 'cross_model_critic',
    passed: Boolean(last?.passed),
    verdict: last?.passed ? 'pass' : 'fail',
    rounds,
    fixHistory,
    finalCritique: last,
  };
}

export async function runCompetingHypotheses(options = {}, injected = {}) {
  const {
    userId, authToken = null, conversationId = null, problem, hypotheses = [],
    workspacePath = null, parentProvider = null, parentModel = null, abortSignal = null, depth = 0,
  } = options;
  const spawn = injected.spawnSubagent || spawnSubagent;
  const wait = injected.waitSubagents || waitSubagents;

  const clean = (Array.isArray(hypotheses) ? hypotheses : []).map((h) => String(h || '').trim()).filter(Boolean).slice(0, MAX_HYPOTHESES);
  const angles = clean.length >= 2
    ? clean
    : [
      'Hypothesis A: Trace control flow, state mutations, and race/concurrency assumptions directly in code.',
      'Hypothesis B: Audit boundary conditions, error handling, schema/contract mismatches, and silent fallbacks.',
      'Hypothesis C: Challenge the stated assumption — look for an upstream or architectural root cause elsewhere.',
    ];

  const launched = [];
  for (let i = 0; i < angles.length; i += 1) {
    const angle = angles[i];
    const res = await spawn(
      {
        userId, authToken, conversationId, role: 'explorer', title: `Hypothesis ${i + 1}`,
        task: [
          `PROBLEM TO INVESTIGATE:\n${problem}`,
          '',
          `YOUR ASSIGNED HYPOTHESIS / ANGLE (${i + 1} of ${angles.length}):\n${angle}`,
          '',
          'Investigate this angle independently using read-only tools. Cite exact file paths, line numbers, and concrete evidence that supports OR falsifies this hypothesis. State clearly if the evidence disproves it.',
        ].join('\n'),
        workspacePath, parentProvider, parentModel, abortSignal, depth, allowNested: true,
      },
      injected.runnerDeps || null,
    );
    if (res.success) launched.push({ index: i + 1, hypothesis: angle, spawned: res });
  }

  if (launched.length === 0) {
    return { success: false, mode: 'competing_hypotheses', error: 'Could not launch any explorer subagents.' };
  }

  const waited = await wait({ userId, conversationId, subagentIds: launched.map((l) => l.spawned.subagentId) });
  const byId = new Map((waited.results || []).map((r) => [r.subagentId, r]));
  const investigations = launched.map((l) => {
    const out = byId.get(l.spawned.subagentId) || {};
    return {
      index: l.index,
      hypothesis: l.hypothesis,
      subagentId: l.spawned.subagentId,
      status: out.status || 'unknown',
      model: out.model || l.spawned.model,
      toolsUsed: out.toolsUsed || [],
      findings: out.output || out.error || '',
    };
  });

  const synthPrompt = [
    'CROSS-FAMILY SYNTHESIS & ADVERSARIAL CHALLENGE',
    `Problem:\n${problem}`,
    '',
    'INDEPENDENT INVESTIGATOR REPORTS:',
    ...investigations.map((inv) => `--- Report ${inv.index} (${inv.hypothesis}) [${inv.status}, tools: ${inv.toolsUsed.join(', ') || 'none'}] ---\n${String(inv.findings || '').slice(0, 5000)}`),
    '',
    'Verify critical or disputed claims directly with read-only tools, challenge unsupported assumptions, identify the best-supported hypothesis, and return your structured verdict JSON.',
  ].join('\n\n');

  const synthSpawn = await spawn(
    {
      userId, authToken, conversationId, role: 'critic', title: 'Cross-family hypothesis synthesizer',
      task: synthPrompt, workspacePath, peerFamily: true, parentProvider, parentModel, abortSignal, depth, allowNested: true,
    },
    injected.runnerDeps || null,
  );

  let synthesis = null;
  if (synthSpawn.success) {
    const synthOut = await resolveOutcome(synthSpawn, wait, userId, conversationId);
    synthesis = {
      subagentId: synthSpawn.subagentId,
      provider: synthOut?.provider || synthSpawn.provider,
      model: synthOut?.model || synthSpawn.model,
      family: synthOut?.family || synthSpawn.family,
      crossFamily: synthOut?.crossFamily ?? synthSpawn.crossFamily,
      status: synthOut?.status || 'failed',
      verdict: synthOut?.verdict || null,
      output: synthOut?.output || synthOut?.error || '',
    };
  }

  return { success: true, mode: 'competing_hypotheses', investigations, synthesis, crossFamily: Boolean(synthesis?.crossFamily) };
}

export default {
  runCrossModelCritic,
  runCompetingHypotheses,
};
