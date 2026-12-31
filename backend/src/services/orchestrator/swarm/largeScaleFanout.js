/**
 * largeScaleFanout.js — Anshu / Cursor mode for large-scale (10+ unit) swarms:
 *   1. Upfront inventory + dependency DAG as ground-truth progress coverage.
 *   2. Golden Reference Slice gate: build & obtain explicit human sign-off on
 *      one representative slice before fanning out remaining units.
 *   3. Merge-forward + async follow-up tasks for conflicts, gate failures, and
 *      non-blocking post-merge critique findings.
 */

export const LARGE_SCALE_THRESHOLD = 10;

export function buildInventoryGraph(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { nodes: [], waves: [], coverage: computeCoverage([]) };
  }

  const byId = new Map();
  const byTitle = new Map();
  const nodes = items.map((item, idx) => {
    const id = String(item.id || `item_${idx + 1}`);
    const title = String(item.title || id).trim();
    const node = {
      id,
      title,
      category: item.category || null,
      status: item.status || 'pending',
      rawDependencies: Array.isArray(item.dependencies) ? item.dependencies : [],
      dependencies: [],
      isReferenceSlice: item.isReferenceSlice === true,
      wave: 0,
    };
    byId.set(id.toLowerCase(), node);
    byTitle.set(title.toLowerCase(), node);
    return node;
  });

  resolveNodeDependencies(nodes, byId, byTitle);
  const waves = computeTopologicalWaves(nodes, byId);
  const cleanNodes = nodes.map(({ rawDependencies: _raw, ...rest }) => rest);
  return { nodes: cleanNodes, waves, coverage: computeCoverage(cleanNodes) };
}

function resolveNodeDependencies(nodes, byId, byTitle) {
  for (const node of nodes) {
    const resolved = [];
    for (const dep of node.rawDependencies) {
      const key = String(dep || '').trim().toLowerCase();
      if (!key) continue;
      const target = byId.get(key) || byTitle.get(key);
      if (target && target.id !== node.id && !resolved.includes(target.id)) {
        resolved.push(target.id);
      }
    }
    node.dependencies = resolved;
  }
}

function computeTopologicalWaves(nodes, byId) {
  const inDegree = new Map(nodes.map((n) => [n.id, n.dependencies.length]));
  const dependents = new Map(nodes.map((n) => [n.id, []]));
  for (const node of nodes) {
    for (const depId of node.dependencies) {
      dependents.get(depId)?.push(node.id);
    }
  }

  const waves = [];
  let remaining = nodes.length;
  let frontier = nodes.filter((n) => inDegree.get(n.id) === 0);

  while (frontier.length > 0) {
    const waveIndex = waves.length;
    const waveIds = [];
    const nextFrontier = [];

    for (const node of frontier) {
      node.wave = waveIndex;
      waveIds.push(node.id);
      remaining -= 1;
      for (const childId of dependents.get(node.id) || []) {
        const nextDeg = (inDegree.get(childId) || 1) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          const child = byId.get(childId.toLowerCase());
          if (child) nextFrontier.push(child);
        }
      }
    }

    waves.push(waveIds);
    frontier = nextFrontier;
  }

  if (remaining > 0) {
    const stuck = nodes.filter((n) => (inDegree.get(n.id) || 0) > 0).map((n) => n.title);
    throw new Error(`Dependency cycle detected in inventory graph involving: ${stuck.join(', ')}`);
  }

  return waves;
}

export function computeCoverage(nodes = [], followUps = []) {
  const list = Array.isArray(nodes) ? nodes : [];
  const total = list.length;
  let completed = 0;
  let running = 0;
  let failed = 0;
  let pending = 0;

  for (const n of list) {
    const s = String(n?.status || 'pending').toLowerCase();
    if (s === 'completed' || s === 'merged') completed += 1;
    else if (s === 'running' || s === 'in_progress') running += 1;
    else if (s === 'failed' || s === 'conflict' || s === 'gate_failed') failed += 1;
    else pending += 1;
  }

  const followUpsPending = Array.isArray(followUps)
    ? followUps.filter((f) => f?.status !== 'completed').length
    : 0;

  return {
    total,
    completed,
    running,
    failed,
    pending,
    followUpsPending,
    coveragePercent: total > 0 ? Math.round((completed / total) * 1000) / 10 : 0,
  };
}

export function evaluateReferenceSliceGate({ tasks = [], swarmConfig = {}, referenceSliceState = null } = {}) {
  if (swarmConfig?.critiqueMode !== 'large_scale_fanout') {
    return { gated: false, stage: 'not_large_scale', allowedTaskIds: null };
  }

  const explicitId = swarmConfig?.referenceSliceTaskId || referenceSliceState?.taskId || null;
  const refTask = explicitId
    ? tasks.find((t) => t.id === explicitId)
    : tasks.find((t) => t.is_reference_slice === true) || tasks[0] || null;

  if (!refTask) {
    return { gated: false, stage: 'no_reference_task', allowedTaskIds: null };
  }

  if (swarmConfig?.referenceSliceApproved === true || referenceSliceState?.approved === true) {
    return {
      gated: false,
      stage: 'approved',
      referenceTaskId: refTask.id,
      allowedTaskIds: null,
      referenceSummary: referenceSliceState?.summary || swarmConfig?.referenceSliceSummary || null,
    };
  }

  if (refTask.status === 'completed') {
    return {
      gated: true,
      stage: 'awaiting_approval',
      referenceTaskId: refTask.id,
      referenceTaskTitle: refTask.title,
      allowedTaskIds: [],
      needsInput: {
        what: `Approve golden reference slice "${refTask.title}" (task ${refTask.id}) before fanning out the remaining ${Math.max(0, tasks.length - 1)} tasks`,
        why: 'Large-scale fan-out locks the quality bar on one approved reference slice first so downstream workers match a verified artifact instead of drifting.',
      },
    };
  }

  return {
    gated: true,
    stage: 'building_reference',
    referenceTaskId: refTask.id,
    referenceTaskTitle: refTask.title,
    allowedTaskIds: [refTask.id],
  };
}

export function formatReferenceSliceContext(referenceSlice) {
  if (!referenceSlice) return '';
  const summary = typeof referenceSlice === 'string'
    ? referenceSlice
    : (referenceSlice.summary || referenceSlice.output || '');
  const files = Array.isArray(referenceSlice?.files) ? referenceSlice.files : [];
  if (!summary && files.length === 0) return '';

  const lines = [
    'APPROVED GOLDEN REFERENCE SLICE (match this architecture, style, and verification quality bar):',
  ];
  if (files.length > 0) lines.push(`Reference files: ${files.join(', ')}`);
  if (summary) lines.push(String(summary).slice(0, 2500));
  return lines.join('\n');
}

export function buildFollowUpTasks(reconciliation, postMergeFindings = [], { baseOrderIndex = 100 } = {}) {
  const followUps = [];

  for (const candidate of reconciliation?.followUpCandidates || []) {
    if (candidate.type === 'merge_conflict') {
      followUps.push({
        kind: 'merge_conflict',
        title: `Resolve merge conflict: ${String(candidate.workerId || candidate.branch).slice(0, 26)}`,
        description:
          `Reconcile branch "${candidate.branch}" (worktree: ${candidate.worktreePath}) onto the integration branch. `
          + `Conflicting files: ${(candidate.conflictFiles || []).join(', ') || 'check git status'}. `
          + 'Done when the branch merges cleanly and all deterministic verification checks pass.',
        orderIndex: baseOrderIndex,
        dependencies: [],
        sourceBranch: candidate.branch,
      });
    } else if (candidate.type === 'gate_failure') {
      followUps.push({
        kind: 'gate_failure',
        title: `Fix gate failure: ${String(candidate.workerId || candidate.branch).slice(0, 30)}`,
        description:
          `Fix deterministic build/test failure on branch "${candidate.branch}" (worktree: ${candidate.worktreePath}). `
          + `Failure details: ${candidate.reason}. `
          + 'Done when all gate commands pass and changes are cleanly committed.',
        orderIndex: baseOrderIndex,
        dependencies: [],
        sourceBranch: candidate.branch,
      });
    }
  }

  for (const finding of Array.isArray(postMergeFindings) ? postMergeFindings : []) {
    const issue = String(finding?.issue || finding?.text || '').trim();
    if (!issue) continue;
    const fileLabel = finding?.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : 'post-merge';
    followUps.push({
      kind: 'polish',
      title: `Follow-up polish: ${fileLabel.slice(0, 30)}`,
      description:
        `Address non-blocking post-merge critique finding at ${fileLabel}: ${issue}`
        + (finding?.fix ? ` Suggested fix: ${finding.fix}` : '')
        + ' Done when the improvement is applied and existing tests pass.',
      orderIndex: baseOrderIndex + 1,
      dependencies: [],
    });
  }

  return followUps;
}

export default {
  LARGE_SCALE_THRESHOLD,
  buildInventoryGraph,
  computeCoverage,
  evaluateReferenceSliceGate,
  formatReferenceSliceContext,
  buildFollowUpTasks,
};
