/**
 * toolEquippedVerifier.js — upgrades evaluators from transcript-only grading to
 * ground-truth verification with real read-only inspection and test tools.
 */

import { requirePort } from '../../../utils/runtimePorts.js';
import { allowedToolNamesForRole } from './subagentRoles.js';
import { runDeterministicGate } from './worktreeIsolation.js';
import { formatSprintContractPrompt } from './sprintContract.js';
import { resolvePeerModel, modelFamilyOf } from '../peerModelResolver.js';

export const DEFAULT_VERIFIER_MAX_TOOL_ROUNDS = 12;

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
    runDeterministicGate,
  };
}

const REQUIRED_VERIFIER_DEPS = ['executeWithTools', 'getAvailableToolSchemas', 'resolveChain'];

async function resolveVerifierDeps(injectedDeps) {
  if (injectedDeps && REQUIRED_VERIFIER_DEPS.every((k) => typeof injectedDeps[k] === 'function')) {
    return { resolvePeerModel, runDeterministicGate, ...injectedDeps };
  }
  const defaults = await defaultDeps();
  return injectedDeps ? { ...defaults, ...injectedDeps } : defaults;
}

export function formatDeterministicEvidence(gateResult) {
  if (!gateResult || gateResult.skipped || !Array.isArray(gateResult.results) || gateResult.results.length === 0) {
    return '';
  }
  const lines = [`DETERMINISTIC VERIFICATION COMMANDS (overall: ${gateResult.passed ? 'PASSED' : 'FAILED'}):`];
  for (const r of gateResult.results) {
    lines.push(`- Command: \`${r.command}\` -> ${r.ok ? 'PASS' : `FAIL (exit ${r.code})`} (${r.durationMs || 0}ms)`);
    if (r.stdout) lines.push(`  stdout: ${r.stdout.slice(0, 1200)}`);
    if (r.stderr) lines.push(`  stderr: ${r.stderr.slice(0, 1200)}`);
  }
  return lines.join('\n');
}

async function pickVerifierModel({ userId, builderProvider, builderModel }, deps) {
  const builderFamily = modelFamilyOf(builderProvider, builderModel);

  try {
    const peer = await deps.resolvePeerModel({ userId, currentProvider: builderProvider, currentModel: builderModel });
    if (peer?.provider && peer?.model) {
      return {
        provider: peer.provider,
        model: peer.model,
        family: peer.family || modelFamilyOf(peer.provider, peer.model),
        crossFamily: Boolean(builderFamily && peer.family && peer.family !== builderFamily),
        providerChain: [{ provider: peer.provider, model: peer.model }],
      };
    }
  } catch { /* fall through */ }

  const { chain } = await deps.resolveChain({
    userId,
    origin: 'goal_eval',
    preferOtherThan: builderProvider || true,
    alsoTry: builderProvider ? [{ provider: builderProvider, model: builderModel }] : [],
  });
  if (!chain?.length) return null;
  const pick = chain[0];
  const fam = modelFamilyOf(pick.provider, pick.model);
  return {
    provider: pick.provider,
    model: pick.model,
    family: fam,
    crossFamily: Boolean(builderFamily && fam && fam !== builderFamily),
    providerChain: chain.map((t) => ({ provider: t.provider, model: t.model })),
  };
}

export async function runToolEquippedVerification(
  {
    prompt, systemPrompt, userId, authToken = null, builderProvider = null, builderModel = null,
    goalId = null, workspaceRoot = null, sprintContract = null, includeBrowser = false,
    maxToolRounds = DEFAULT_VERIFIER_MAX_TOOL_ROUNDS, signal = null, accumulateUsage = null,
  },
  injectedDeps = null,
) {
  const deps = await resolveVerifierDeps(injectedDeps);
  const verifierModel = await pickVerifierModel({ userId, builderProvider, builderModel }, deps);
  if (!verifierModel) throw new Error('No verifier model configured for tool-equipped verification.');

  const gateCommands = Array.isArray(sprintContract?.verificationCommands) ? sprintContract.verificationCommands : [];
  const deterministicGate = workspaceRoot && gateCommands.length > 0
    ? await deps.runDeterministicGate(workspaceRoot, { commands: gateCommands, signal, failFast: false })
    : null;

  const allowedNames = allowedToolNamesForRole('critic', { includeBrowser });
  const allSchemas = await deps.getAvailableToolSchemas({ userId, asyncEnabled: false });
  const toolSchemas = allSchemas.filter((s) => allowedNames.has(s?.function?.name));

  const sections = [prompt];
  const contractBlock = formatSprintContractPrompt(sprintContract);
  if (contractBlock) sections.push(contractBlock);
  const gateBlock = formatDeterministicEvidence(deterministicGate);
  if (gateBlock) sections.push(gateBlock);
  if (workspaceRoot) {
    sections.push(
      `GROUND-TRUTH VERIFICATION TOOLS AVAILABLE (workspace: ${workspaceRoot}):\n`
      + 'Use your read-only inspection tools (`read_file`, `grep_files`, `glob_files`, `list_files`, and read-only `execute_shell_command` for git diff/tests/checks) '
      + 'to verify claimed files, diffs, and behavior directly before issuing your final JSON verdict. Never accept unverified prose.',
    );
  }

  const enrichedSystem = [
    systemPrompt,
    'You have read-only verification tools. Inspect real workspace files or run read-only checks to verify claims, then return ONLY the final valid JSON object.',
  ].filter(Boolean).join('\n\n');

  const execResult = await deps.executeWithTools({
    provider: verifierModel.provider,
    model: verifierModel.model,
    providerChain: verifierModel.providerChain,
    userId,
    authToken,
    messages: [{ role: 'user', content: sections.join('\n\n') }],
    toolSchemas,
    systemPrompt: enrichedSystem,
    maxToolRounds,
    signal,
    ledger: { origin: 'goal_eval', originId: goalId },
    context: {
      userId,
      conversationId: goalId ? `goal-verify:${goalId}` : 'goal-verify',
      _toolCeiling: allowedNames,
      readOnlyVerifyShell: true,
      ...(workspaceRoot ? { workspaceRoot } : {}),
    },
  });

  if (execResult?.usage && typeof accumulateUsage === 'function') {
    accumulateUsage(execResult.usage, { provider: verifierModel.provider, model: verifierModel.model });
  }
  if (execResult?.error || execResult?.success === false || execResult?.recoveredFromError) {
    throw new Error(execResult.error || execResult.recoveredError || 'Tool-equipped verifier execution failed');
  }

  const toolExecs = Array.isArray(execResult?.toolExecutions) ? execResult.toolExecutions : [];
  const inspectedFiles = [...new Set(
    toolExecs
      .filter((t) => ['read_file', 'list_files', 'grep_files', 'glob_files'].includes(t?.name))
      .map((t) => t?.arguments?.path)
      .filter((p) => typeof p === 'string' && p.trim()),
  )];

  return {
    text: typeof execResult?.content === 'string' ? execResult.content : '',
    verificationEvidence: {
      mode: 'tool_equipped',
      provider: verifierModel.provider,
      model: verifierModel.model,
      family: verifierModel.family,
      crossFamily: verifierModel.crossFamily,
      toolCallCount: toolExecs.length,
      toolsUsed: [...new Set(toolExecs.map((t) => t?.name).filter(Boolean))],
      inspectedFiles,
      deterministicChecks: deterministicGate
        ? {
          passed: deterministicGate.passed,
          results: deterministicGate.results.map(({ command, ok, code, durationMs }) => ({ command, ok, code, durationMs })),
        }
        : null,
    },
  };
}

export default {
  DEFAULT_VERIFIER_MAX_TOOL_ROUNDS,
  formatDeterministicEvidence,
  runToolEquippedVerification,
};
