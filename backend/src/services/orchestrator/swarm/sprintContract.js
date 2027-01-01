/**
 * sprintContract.js — explicit upfront Sprint / Acceptance Contracts shared
 * between generator (worker) and tool-equipped verifier (evaluator/critic).
 */

const cleanList = (values, max = 12) => (Array.isArray(values) ? values : [])
  .map((item) => String(typeof item === 'object' && item ? item.text ?? item.command ?? '' : item ?? '').trim())
  .filter(Boolean)
  .slice(0, max);

export function parseSprintContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const deliverables = cleanList(raw.deliverables);
  const acceptanceChecks = cleanList(raw.acceptanceChecks || raw.checks || raw.checklist);
  const verificationCommands = cleanList(raw.verificationCommands || raw.gateCommands, 8);
  const protectedPaths = cleanList(raw.protectedPaths, 24);
  const allowRemovals = cleanList(raw.allowRemovals, 24);
  const referenceSlice = typeof raw.referenceSlice === 'string' && raw.referenceSlice.trim()
    ? raw.referenceSlice.trim()
    : (raw.referenceSlice && typeof raw.referenceSlice === 'object' ? raw.referenceSlice : null);

  if (
    deliverables.length === 0 &&
    acceptanceChecks.length === 0 &&
    verificationCommands.length === 0 &&
    protectedPaths.length === 0 &&
    allowRemovals.length === 0 &&
    !referenceSlice
  ) {
    return null;
  }

  return {
    version: 1,
    deliverables,
    acceptanceChecks,
    verificationCommands,
    ...(protectedPaths.length ? { protectedPaths } : {}),
    ...(allowRemovals.length ? { allowRemovals } : {}),
    ...(referenceSlice ? { referenceSlice } : {}),
  };
}

export function buildSprintContract({ goal = null, task = null, verificationCommands = [], referenceSlice = null } = {}) {
  const existing = parseSprintContract(
    task?.sprintContract
    || goal?.world_state?.sprintContracts?.[task?.id]
    || goal?.success_criteria?.sprintContract,
  );

  const description = String(task?.description || '').trim();
  const doneWhenMatch = description.match(/done when[:\s-]+([^\n]+)/i);
  const inferredChecks = doneWhenMatch?.[1] ? [doneWhenMatch[1].trim()] : [];

  const deliverables = cleanList([
    ...(existing?.deliverables || []),
    ...(task?.deliverables || []),
  ]);

  const acceptanceChecks = [...new Set(cleanList([
    ...(existing?.acceptanceChecks || []),
    ...inferredChecks,
    ...(!task && Array.isArray(goal?.success_criteria?.checklist) ? goal.success_criteria.checklist : []),
  ]))];

  const commands = [...new Set(cleanList([
    ...(existing?.verificationCommands || []),
    ...(Array.isArray(verificationCommands) ? verificationCommands : []),
    ...(Array.isArray(goal?.world_state?.swarmConfig?.gateCommands) ? goal.world_state.swarmConfig.gateCommands : []),
  ], 8))];

  const protectedPaths = [...new Set(cleanList([
    ...(existing?.protectedPaths || []),
    ...(task?.protectedPaths || []),
  ], 24))];
  const allowRemovals = [...new Set(cleanList([
    ...(existing?.allowRemovals || []),
    ...(task?.allowRemovals || []),
  ], 24))];

  const refSlice = referenceSlice || existing?.referenceSlice || goal?.world_state?.referenceSlice || null;

  return {
    version: 1,
    taskId: task?.id || null,
    deliverables,
    acceptanceChecks,
    verificationCommands: commands,
    ...(protectedPaths.length ? { protectedPaths } : {}),
    ...(allowRemovals.length ? { allowRemovals } : {}),
    ...(refSlice ? { referenceSlice: refSlice } : {}),
  };
}

export function formatSprintContractPrompt(contract) {
  const normalized = parseSprintContract(contract);
  if (!normalized) return '';

  const lines = ['SPRINT / ACCEPTANCE CONTRACT (agreed before execution; verified against real files and commands):'];
  if (normalized.deliverables.length > 0) {
    lines.push('Expected deliverables:');
    for (const d of normalized.deliverables) lines.push(`- ${d}`);
  }
  if (normalized.acceptanceChecks.length > 0) {
    lines.push('Verifiable acceptance checks:');
    for (const c of normalized.acceptanceChecks) lines.push(`- [ ] ${c}`);
  }
  if (normalized.verificationCommands.length > 0) {
    lines.push('Deterministic verification commands:');
    for (const cmd of normalized.verificationCommands) lines.push(`- \`${cmd}\``);
  }
  if (normalized.referenceSlice) {
    const refText = typeof normalized.referenceSlice === 'string'
      ? normalized.referenceSlice
      : JSON.stringify(normalized.referenceSlice);
    lines.push(`Reference slice quality bar: ${refText}`);
  }
  return lines.join('\n');
}

export default {
  parseSprintContract,
  buildSprintContract,
  formatSprintContractPrompt,
};
