/**
 * subagentRoles.js — built-in ephemeral subagent role presets (`explorer`,
 * `critic`, `worker`) with strict tool surfaces, model-selection strategies,
 * and focused system prompts.
 */

export const EXPLORER_TOOLS = Object.freeze([
  'read_file',
  'list_files',
  'grep_files',
  'glob_files',
  'query_data',
  'web_search',
  'web_scrape',
  'recall',
  'list_recent',
  'get_trace',
]);

export const CRITIC_BASE_TOOLS = Object.freeze([
  'read_file',
  'list_files',
  'grep_files',
  'glob_files',
  'query_data',
  'execute_shell_command',
]);

export const WORKER_TOOLS = Object.freeze([
  'read_file',
  'write_file',
  'edit_file',
  'list_files',
  'grep_files',
  'glob_files',
  'query_data',
  'execute_shell_command',
  'execute_javascript_code',
  'web_search',
  'web_scrape',
]);

export const SUBAGENT_ROLES = Object.freeze({
  explorer: Object.freeze({
    name: 'explorer',
    description: 'Fast, read-only investigator that gathers codebase or web evidence and returns distilled findings.',
    allowedTools: EXPLORER_TOOLS,
    readOnlyVerifyShell: false,
    isolateWorktreeByDefault: false,
    modelStrategy: 'fast',
    ledgerOrigin: 'system',
    defaultMaxToolRounds: 20,
  }),
  critic: Object.freeze({
    name: 'critic',
    description: 'Isolated cross-family adversarial verifier with read-only inspection and verification tools.',
    allowedTools: CRITIC_BASE_TOOLS,
    readOnlyVerifyShell: true,
    isolateWorktreeByDefault: false,
    modelStrategy: 'peer_family',
    ledgerOrigin: 'goal_eval',
    defaultMaxToolRounds: 20,
  }),
  worker: Object.freeze({
    name: 'worker',
    description: 'Scoped implementer that executes edits in an isolated Git worktree when working in a repository.',
    allowedTools: WORKER_TOOLS,
    readOnlyVerifyShell: false,
    isolateWorktreeByDefault: true,
    modelStrategy: 'inherit_or_high',
    ledgerOrigin: 'goal_task',
    defaultMaxToolRounds: 50,
  }),
});

export function getRolePreset(role) {
  const key = String(role || '').trim().toLowerCase();
  const preset = SUBAGENT_ROLES[key];
  if (!preset) {
    throw new Error(`Unknown subagent role "${role}". Valid roles: ${Object.keys(SUBAGENT_ROLES).join(', ')}.`);
  }
  return preset;
}

export function allowedToolNamesForRole(role, { includeBrowser = false } = {}) {
  const preset = getRolePreset(role);
  const set = new Set(preset.allowedTools);
  if (includeBrowser && (preset.name === 'critic' || preset.name === 'explorer')) {
    set.add('browser');
  }
  return set;
}

const ROLE_PROMPT_LINES = Object.freeze({
  explorer: [
    'You are an ephemeral EXPLORER subagent. Your job is fast, thorough, read-only investigation so the parent conversation stays clean.',
    '- Inspect actual files, search results, or logs using your read-only tools. Never guess or fabricate file contents or line numbers.',
    '- Do not attempt to modify files or run mutating actions.',
    '- Return a concise, high-signal report with exact file paths, line numbers, symbols, and concrete evidence.',
  ],
  critic: [
    'You are an independent, skeptical CRITIC subagent reviewing work produced by another agent.',
    '- Do NOT trust summaries, claims, or prose from the builder. Verify ground-truth state directly with your read-only file, search, and verification shell tools (e.g., git diff, git status, tests, typecheck, lint).',
    '- Your shell is strictly read-only verification mode: inspect and run checks, never edit files or mutate git state.',
    '- Look actively for bugs, edge cases, silent regressions, missing tests, and unmet acceptance criteria.',
    '- Any avoidable defect or unverified requirement MUST be reported as a concrete finding with file path, line number (when applicable), evidence, and a specific fix.',
    '- End your response with a valid JSON block matching this schema:',
    '```json',
    '{',
    '  "verdict": "pass" | "fail",',
    '  "score": 0-100,',
    '  "blockingDefects": [{ "file": "path", "line": 0, "severity": "blocking", "issue": "...", "evidence": "...", "fix": "..." }],',
    '  "warnings": [{ "file": "path", "line": 0, "severity": "warning", "issue": "..." }],',
    '  "verifiedChecks": ["exact command or file check you executed"],',
    '  "summary": "concise bottom-line verdict"',
    '}',
    '```',
  ],
  worker: [
    'You are a scoped WORKER subagent executing one well-defined unit of work.',
    '- Make clean, minimal, production-quality changes strictly within the assigned scope.',
    '- Verify your changes with real tests or checks before finishing.',
    '- End with a concise structured handoff: files modified, checks run (with real pass/fail outcomes), and any remaining risks or follow-ups.',
  ],
});

export function buildRoleSystemPrompt(role, { workspaceRoot = null, worktreeBranch = null, acceptanceCriteria = null } = {}) {
  const preset = getRolePreset(role);
  const lines = [...ROLE_PROMPT_LINES[preset.name]];

  if (workspaceRoot) {
    lines.push('', `WORKSPACE ROOT: ${workspaceRoot}`);
    if (worktreeBranch) {
      lines.push(`ISOLATED GIT WORKTREE BRANCH: ${worktreeBranch} (all edits and relative paths stay inside this isolated worktree).`);
    }
  }

  if (Array.isArray(acceptanceCriteria) && acceptanceCriteria.length > 0) {
    lines.push('', 'ACCEPTANCE CONTRACT (every item must be satisfied and verifiable):');
    for (const item of acceptanceCriteria) {
      const text = String(item || '').trim();
      if (text) lines.push(`- ${text}`);
    }
  }

  return lines.join('\n');
}

export default {
  EXPLORER_TOOLS,
  CRITIC_BASE_TOOLS,
  WORKER_TOOLS,
  SUBAGENT_ROLES,
  getRolePreset,
  allowedToolNamesForRole,
  buildRoleSystemPrompt,
};
