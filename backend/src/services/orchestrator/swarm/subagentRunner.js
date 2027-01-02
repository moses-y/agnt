/**
 * subagentRunner.js — in-turn ephemeral subagent execution for EVERY chat.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { requirePort } from '../../../utils/runtimePorts.js';
import {
  getRolePreset,
  allowedToolNamesForRole,
  buildRoleSystemPrompt,
} from './subagentRoles.js';
import {
  detectGitRepo,
  provisionWorkerWorktree,
  inspectWorktree,
  runDeterministicGate,
} from './worktreeIsolation.js';
import {
  resolvePeerModel,
  validateExplicitModelPin,
  modelFamilyOf,
} from '../peerModelResolver.js';
import { applyCleanRoomContext } from '../../ai/kernel/cleanRoomContext.js';

export const MAX_SUBAGENT_DEPTH = 1;
export const MAX_CONCURRENT_SUBAGENTS = 6;
const MAX_STORED_RECORDS_PER_SCOPE = 64;
const DEFAULT_WAIT_TIMEOUT_MS = 300_000;

const _scopes = new Map();

function scopeKeyFor(userId, conversationId) {
  return `${userId || 'anon'}::${conversationId || 'default'}`;
}

function getScopeMap(scopeKey) {
  let map = _scopes.get(scopeKey);
  if (!map) {
    map = new Map();
    _scopes.set(scopeKey, map);
  }
  return map;
}

function pruneScope(map) {
  if (map.size <= MAX_STORED_RECORDS_PER_SCOPE) return;
  for (const [id, rec] of map.entries()) {
    if (map.size <= MAX_STORED_RECORDS_PER_SCOPE) break;
    if (rec.status !== 'running') map.delete(id);
  }
}

export function _resetSubagentRegistryForTests() {
  _scopes.clear();
}

function extractJsonCandidates(text) {
  const candidates = [];
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    candidates.push(fenced[i][1].trim());
  }
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  return candidates;
}

function normalizeParsedVerdict(parsed) {
  const blockingDefects = Array.isArray(parsed.blockingDefects) ? parsed.blockingDefects : [];
  const verdictRaw = String(parsed.verdict || '').toLowerCase();
  const verdict = verdictRaw === 'pass' || verdictRaw === 'fail'
    ? verdictRaw
    : (blockingDefects.length > 0 ? 'fail' : 'pass');
  const score = Number.isFinite(Number(parsed.score)) ? Math.max(0, Math.min(100, Number(parsed.score))) : null;
  return {
    verdict,
    passed: verdict === 'pass' && blockingDefects.length === 0,
    score,
    blockingDefects,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
    verifiedChecks: Array.isArray(parsed.verifiedChecks) ? parsed.verifiedChecks : [],
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
  };
}

export function parseCriticVerdict(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  for (const candidate of extractJsonCandidates(text)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeParsedVerdict(parsed);
      }
    } catch {
      // Try next candidate block.
    }
  }
  return null;
}

async function defaultDeps() {
  const [{ default: LlmExecutionService }, modelRouter] = await Promise.all([
    import('../../ai/LlmExecutionService.js'),
    import('../../ai/ModelRouter.js'),
  ]);
  return {
    executeWithTools: (opts) => LlmExecutionService.executeWithTools(opts),
    getAvailableToolSchemas: ({ userId = null, ...rest } = {}) => requirePort('orchestrator.tools').getAvailableToolSchemas({ userId, ...rest }),
    resolveChain: (args) => modelRouter.resolveChain(args),
    resolvePeerModel,
    validateExplicitModelPin,
    detectGitRepo,
    provisionWorkerWorktree,
    inspectWorktree,
    runDeterministicGate,
  };
}

const REQUIRED_RUNNER_DEPS = ['executeWithTools', 'getAvailableToolSchemas', 'resolveChain'];

async function resolveRunnerDeps(injectedDeps) {
  if (injectedDeps && REQUIRED_RUNNER_DEPS.every((k) => typeof injectedDeps[k] === 'function')) {
    return {
      resolvePeerModel,
      validateExplicitModelPin,
      detectGitRepo,
      provisionWorkerWorktree,
      inspectWorktree,
      runDeterministicGate,
      ...injectedDeps,
    };
  }
  const defaults = await defaultDeps();
  return injectedDeps ? { ...defaults, ...injectedDeps } : defaults;
}

function buildModelPick(provider, model, parentFamily, chain, selectionSource) {
  const family = modelFamilyOf(provider, model);
  return {
    provider,
    model,
    family,
    crossFamily: Boolean(parentFamily && family && family !== parentFamily),
    providerChain: chain || [{ provider, model }],
    selectionSource,
  };
}

async function tryPeerSelection({ userId, preset, parentProvider, parentModel, parentFamily }, deps) {
  try {
    const peer = await deps.resolvePeerModel({ userId, currentProvider: parentProvider, currentModel: parentModel });
    if (peer?.provider && peer?.model) {
      return buildModelPick(peer.provider, peer.model, parentFamily, null, `peer:${peer.source || 'resolved'}`);
    }
  } catch { /* fall through */ }

  try {
    const { chain } = await deps.resolveChain({
      userId,
      origin: preset.ledgerOrigin,
      preferOtherThan: parentProvider || true,
      alsoTry: parentProvider ? [{ provider: parentProvider, model: parentModel }] : [],
    });
    if (chain?.length) {
      return buildModelPick(chain[0].provider, chain[0].model, parentFamily, chain.map((t) => ({ provider: t.provider, model: t.model })), 'router_other_family');
    }
  } catch { /* fall through */ }
  return null;
}

async function tryFastSelection({ userId, parentProvider, parentModel, parentFamily }, deps) {
  try {
    const { chain } = await deps.resolveChain({
      userId,
      origin: 'system',
      intentInput: { stake: 'low', hasTools: true },
      alsoTry: parentProvider ? [{ provider: parentProvider, model: parentModel }] : [],
    });
    if (chain?.length) {
      return buildModelPick(chain[0].provider, chain[0].model, parentFamily, chain.map((t) => ({ provider: t.provider, model: t.model })), 'router_fast');
    }
  } catch { /* fall through */ }
  return null;
}

export async function resolveSubagentModel(
  { userId, role, provider = null, model = null, peerFamily = null, parentProvider = null, parentModel = null },
  deps,
) {
  const preset = getRolePreset(role);
  const parentFamily = modelFamilyOf(parentProvider, parentModel);

  if (provider || model) {
    const pin = deps.validateExplicitModelPin({ provider, model, fallbackProvider: parentProvider });
    if (!pin.ok) throw new Error(pin.error);
    return buildModelPick(pin.provider, pin.model, parentFamily, null, 'explicit');
  }

  const wantPeer = peerFamily === true || (peerFamily !== false && preset.modelStrategy === 'peer_family');
  if (wantPeer) {
    const peerPick = await tryPeerSelection({ userId, preset, parentProvider, parentModel, parentFamily }, deps);
    if (peerPick) return peerPick;
  }

  if (preset.modelStrategy === 'fast') {
    const fastPick = await tryFastSelection({ userId, parentProvider, parentModel, parentFamily }, deps);
    if (fastPick) return fastPick;
  }

  if (parentProvider && parentModel) {
    return buildModelPick(parentProvider, parentModel, parentFamily, null, 'inherited');
  }

  const { chain } = await deps.resolveChain({ userId, origin: preset.ledgerOrigin });
  if (!chain?.length) throw new Error('No AI model configured to run subagent.');
  return buildModelPick(chain[0].provider, chain[0].model, parentFamily, chain.map((t) => ({ provider: t.provider, model: t.model })), 'router_default');
}

function summarizeRecord(record) {
  return {
    subagentId: record.subagentId,
    role: record.role,
    title: record.title,
    status: record.status,
    provider: record.provider,
    model: record.model,
    family: record.family,
    crossFamily: record.crossFamily,
    toolCallCount: record.toolCallCount,
    toolsUsed: record.toolsUsed,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    output: record.output,
    ...(record.verdict ? { verdict: record.verdict } : {}),
    ...(record.worktree ? { worktree: record.worktree } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

function prepareWorkspace({ isolateWorktree, preset, workspacePath, repoPath, cleanTitle, baseRef }, deps) {
  const shouldIsolate = isolateWorktree === true || (isolateWorktree === null && preset.isolateWorktreeByDefault === true);
  let effectiveWorkspaceRoot = typeof workspacePath === 'string' && workspacePath.trim()
    ? path.resolve(workspacePath.trim())
    : null;
  let worktree = null;

  if (shouldIsolate) {
    const probePath = repoPath || effectiveWorkspaceRoot;
    const repoRoot = probePath ? deps.detectGitRepo(probePath) : null;
    if (repoRoot) {
      worktree = deps.provisionWorkerWorktree({ repoRoot, slug: cleanTitle, baseRef });
      effectiveWorkspaceRoot = worktree.path;
    }
  }
  return { worktree, effectiveWorkspaceRoot };
}

async function executeSubagentTask({ record, preset, modelSelection, userId, authToken, conversationId, prompt, toolSchemas, systemPrompt, rounds, controller, allowedNames, effectiveWorkspaceRoot, worktree, gateCommands, depth }, deps) {
  try {
    const execResult = await deps.executeWithTools({
      provider: modelSelection.provider,
      model: modelSelection.model,
      providerChain: modelSelection.providerChain,
      userId,
      authToken,
      messages: [{ role: 'user', content: prompt }],
      toolSchemas,
      systemPrompt,
      maxToolRounds: rounds,
      signal: controller.signal,
      ledger: { origin: preset.ledgerOrigin, originId: conversationId || record.subagentId },
      context: {
        userId,
        conversationId: `subagent:${record.subagentId}`,
        _subagentDepth: depth + 1,
        _subagentRole: preset.name,
        _toolCeiling: allowedNames,
        readOnlyVerifyShell: preset.readOnlyVerifyShell === true,
        enforceRuntimeFileLock: true,
        ...(effectiveWorkspaceRoot ? { workspaceRoot: effectiveWorkspaceRoot } : {}),
      },
    });

    const toolExecs = Array.isArray(execResult?.toolExecutions) ? execResult.toolExecutions : [];
    record.toolCallCount = toolExecs.length;
    record.toolsUsed = [...new Set(toolExecs.map((t) => t?.name).filter(Boolean))];
    record.output = typeof execResult?.content === 'string' ? execResult.content : '';

    if (execResult?.error || execResult?.success === false || execResult?.recoveredFromError) {
      record.status = 'failed';
      record.error = execResult.error || execResult.recoveredError || 'Subagent execution failed';
    } else {
      record.status = 'completed';
    }

    if (preset.name === 'critic') record.verdict = parseCriticVerdict(record.output);
    if (worktree) await finalizeWorktreeRecord(record, worktree, gateCommands, controller.signal, deps);
  } catch (err) {
    record.status = controller.signal.aborted ? 'cancelled' : 'failed';
    record.error = err?.message || String(err);
  } finally {
    record.finishedAt = new Date().toISOString();
  }
  return summarizeRecord(record);
}

async function finalizeWorktreeRecord(record, worktree, gateCommands, signal, deps) {
  const inspected = deps.inspectWorktree(worktree.path, worktree.baseCommit);
  let gate = null;
  if (Array.isArray(gateCommands) && gateCommands.length > 0 && inspected.hasWork) {
    gate = await deps.runDeterministicGate(worktree.path, { commands: gateCommands, signal });
  }
  record.worktree = {
    ...record.worktree,
    hasWork: inspected.hasWork,
    changedFiles: inspected.changedFiles,
    diffStat: inspected.diffStat,
    diff: inspected.diff,
    aheadCount: inspected.aheadCount,
    gate,
  };
}

function validateSpawnRequest({ userId, task, allowNested, depth, role, scopeMap }) {
  if (!userId) return { error: 'An authenticated user is required to spawn a subagent.' };
  const prompt = typeof task === 'string' ? task.trim() : '';
  if (!prompt) return { error: 'task is required and must be a non-empty string.' };
  if (!allowNested && depth >= MAX_SUBAGENT_DEPTH) {
    return { error: `Subagent nesting depth limit (${MAX_SUBAGENT_DEPTH}) reached. Return your findings to the parent instead of spawning nested subagents.` };
  }
  const activeCount = [...scopeMap.values()].filter((r) => r.status === 'running').length;
  if (activeCount >= MAX_CONCURRENT_SUBAGENTS) {
    return { error: `Maximum concurrent subagents (${MAX_CONCURRENT_SUBAGENTS}) reached for this conversation. Call wait_subagents before spawning more.` };
  }
  try {
    return { prompt, preset: getRolePreset(role) };
  } catch (err) {
    return { error: err.message };
  }
}

export async function spawnSubagent(options = {}, injectedDeps = null) {
  const {
    userId, authToken = null, conversationId = null, role = 'explorer', task, title = null,
    workspacePath = null, repoPath = null, isolateWorktree = null, baseRef = 'HEAD',
    peerFamily = null, provider = null, model = null, acceptanceCriteria = null,
    includeBrowser = false, maxToolRounds = null, gateCommands = [],
    parentProvider = null, parentModel = null, abortSignal = null, depth = 0, allowNested = false,
    activeSkills = [], cleanRoom = null,
  } = options;

  const scopeMap = getScopeMap(scopeKeyFor(userId, conversationId));
  const check = validateSpawnRequest({ userId, task, allowNested, depth, role, scopeMap });
  if (check.error) return { success: false, error: check.error };

  const { prompt, preset } = check;
  const deps = await resolveRunnerDeps(injectedDeps);

  let modelSelection;
  try {
    modelSelection = await resolveSubagentModel({ userId, role: preset.name, provider, model, peerFamily, parentProvider, parentModel }, deps);
  } catch (err) {
    return { success: false, error: `Could not select model for ${preset.name} subagent: ${err.message}` };
  }

  const subagentId = `sub_${preset.name}_${crypto.randomBytes(4).toString('hex')}`;
  const cleanTitle = (typeof title === 'string' && title.trim())
    ? title.trim().slice(0, 80)
    : `${preset.name}: ${prompt.split('\n')[0].slice(0, 60)}`;

  let workspace;
  try {
    workspace = prepareWorkspace({ isolateWorktree, preset, workspacePath, repoPath, cleanTitle, baseRef }, deps);
  } catch (wtErr) {
    return { success: false, error: `Failed to provision isolated worktree: ${wtErr.message}` };
  }

  const allowedNames = allowedToolNamesForRole(preset.name, { includeBrowser });
  const allSchemas = await deps.getAvailableToolSchemas({ userId, asyncEnabled: false });
  const toolSchemas = allSchemas.filter((s) => allowedNames.has(s?.function?.name));
  const rawSystemPrompt = buildRoleSystemPrompt(preset.name, {
    workspaceRoot: workspace.effectiveWorkspaceRoot,
    worktreeBranch: workspace.worktree?.branch || null,
    acceptanceCriteria,
  });
  const cleanRoomState = applyCleanRoomContext({
    systemPrompt: rawSystemPrompt,
    activeSkills,
    prompt,
    toolsEnabled: toolSchemas.length > 0,
    forceCleanRoom: cleanRoom === true,
  });
  const systemPrompt = cleanRoomState.systemPrompt;

  const controller = new AbortController();
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort(abortSignal.reason);
    else abortSignal.addEventListener('abort', () => controller.abort(abortSignal.reason), { once: true });
  }

  const record = {
    subagentId,
    role: preset.name,
    title: cleanTitle,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    provider: modelSelection.provider,
    model: modelSelection.model,
    family: modelSelection.family,
    crossFamily: modelSelection.crossFamily,
    selectionSource: modelSelection.selectionSource,
    worktree: workspace.worktree
      ? { path: workspace.worktree.path, branch: workspace.worktree.branch, repoRoot: workspace.worktree.repoRoot, baseCommit: workspace.worktree.baseCommit }
      : null,
    output: null,
    verdict: null,
    toolCallCount: 0,
    toolsUsed: [],
    error: null,
    done: null,
  };

  scopeMap.set(subagentId, record);
  pruneScope(scopeMap);

  const rounds = Number.isInteger(maxToolRounds) && maxToolRounds > 0
    ? Math.min(maxToolRounds, 100)
    : preset.defaultMaxToolRounds;

  record.done = executeSubagentTask({
    record, preset, modelSelection, userId, authToken, conversationId, prompt,
    toolSchemas, systemPrompt, rounds, controller, allowedNames,
    effectiveWorkspaceRoot: workspace.effectiveWorkspaceRoot,
    worktree: workspace.worktree, gateCommands, depth,
  }, deps);

  return {
    success: true,
    subagentId,
    role: record.role,
    title: record.title,
    status: record.status,
    provider: record.provider,
    model: record.model,
    family: record.family,
    crossFamily: record.crossFamily,
    selectionSource: record.selectionSource,
    ...(record.worktree ? { worktree: { path: record.worktree.path, branch: record.worktree.branch } } : {}),
    done: record.done,
  };
}

export async function waitSubagents({
  userId,
  conversationId = null,
  subagentIds = null,
  mode = 'all',
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
} = {}) {
  const scopeMap = getScopeMap(scopeKeyFor(userId, conversationId));
  let targets;

  if (Array.isArray(subagentIds) && subagentIds.length > 0) {
    targets = subagentIds.map((id) => scopeMap.get(id)).filter(Boolean);
    if (targets.length === 0) {
      return { success: false, error: `No matching subagents found: ${subagentIds.join(', ')}` };
    }
  } else {
    targets = [...scopeMap.values()].filter((r) => r.status === 'running');
    if (targets.length === 0) targets = [...scopeMap.values()].slice(-8);
  }

  if (targets.length === 0) return { success: true, timedOut: false, results: [], pendingCount: 0 };

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.min(Number(timeoutMs), 600_000)
    : DEFAULT_WAIT_TIMEOUT_MS;

  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('__TIMEOUT__'), effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const runningPromises = targets.filter((t) => t.status === 'running' && t.done).map((t) => t.done);
  let timedOut = false;

  if (runningPromises.length > 0) {
    const waiter = mode === 'any' ? Promise.race(runningPromises) : Promise.allSettled(runningPromises);
    const winner = await Promise.race([waiter, timeoutPromise]);
    if (winner === '__TIMEOUT__') timedOut = true;
  }
  clearTimeout(timer);

  const results = targets.map(summarizeRecord);
  return { success: true, timedOut, pendingCount: results.filter((r) => r.status === 'running').length, results };
}

export function listSubagents({ userId, conversationId = null } = {}) {
  return [...getScopeMap(scopeKeyFor(userId, conversationId)).values()].map(summarizeRecord);
}

export function getSubagentWorktrees({ userId, conversationId = null, subagentIds = null } = {}) {
  const list = listSubagents({ userId, conversationId });
  const wanted = Array.isArray(subagentIds) && subagentIds.length > 0 ? new Set(subagentIds) : null;
  return list
    .filter((r) => r.worktree?.path && r.worktree?.branch && (!wanted || wanted.has(r.subagentId)))
    .map((r) => ({
      id: r.subagentId,
      label: r.title,
      worktreePath: r.worktree.path,
      branch: r.worktree.branch,
      repoRoot: r.worktree.repoRoot,
      baseCommit: r.worktree.baseCommit,
    }));
}

export default {
  MAX_SUBAGENT_DEPTH,
  MAX_CONCURRENT_SUBAGENTS,
  parseCriticVerdict,
  resolveSubagentModel,
  spawnSubagent,
  waitSubagents,
  listSubagents,
  getSubagentWorktrees,
  _resetSubagentRegistryForTests,
};
