/** Checks whether file paths or shell commands modify protected runtime state or normative instruction files. */
import { isNormativeTargetPath, classifyNormativeContent } from './normativeGuard.js';

const LEDGER_FILE_PATTERNS = [
  /(?:^|\/)agnt\.db(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)archive-traces\.db(?:-wal|-shm|-journal)?$/i,
  /(?:^|\/)run-journal(?:[^/]*)\.jsonl$/i,
  /(?:^|\/)execution-ledger(?:[^/]*)\.(?:db|jsonl)$/i,
];

const CORE_GUARD_MODULE_PATTERNS = [
  /(?:^|\/)services\/execution\/LedgerRecorder\.js$/i,
  /(?:^|\/)services\/security\/(?:runtimeFileGuard|shellEnvGuard|normativeGuard)\.js$/i,
  /(?:^|\/)services\/orchestrator\/swarm\/(?:diffConservation|verifyCommandGuard)\.js$/i,
];

const SHELL_MUTATION_RE =
  /(?:>>?|\b(?:del|erase|rm|rmdir|rd|move|mv|ren|rename|truncate|copy|cp|set-content|out-file|remove-item|clear-content)\b|\bsqlite3?\b[^|&;]*\b(?:delete|drop|update|alter|insert|replace|vacuum)\b)/i;

const SHELL_LEDGER_TARGET_RE =
  /(?:agnt\.db(?:-wal|-shm|-journal)?|archive-traces\.db(?:-wal|-shm|-journal)?|run-journal[^\s"'`]*\.jsonl|execution-ledger[^\s"'`]*\.(?:db|jsonl))/i;

const SHELL_GUARD_MODULE_TARGET_RE =
  /(?:LedgerRecorder\.js|runtimeFileGuard\.js|shellEnvGuard\.js|normativeGuard\.js|diffConservation\.js|verifyCommandGuard\.js)/i;

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').trim();
}

/** Evaluates whether writing or deleting targetPath is allowed under the current execution context. */
export function checkProtectedRuntimePath(
  targetPath,
  { enforceRuntimeFileLock = false, allowLedgerWrite = false } = {},
) {
  const normalized = normalizePath(targetPath);
  if (!normalized) return { allowed: true, category: null, reason: null };

  if (!allowLedgerWrite && LEDGER_FILE_PATTERNS.some((re) => re.test(normalized))) {
    return {
      allowed: false,
      category: 'runtime_ledger',
      reason: `Direct modification of runtime database or journal file is blocked: ${normalized}`,
    };
  }

  if (enforceRuntimeFileLock && CORE_GUARD_MODULE_PATTERNS.some((re) => re.test(normalized))) {
    return {
      allowed: false,
      category: 'runtime_guard_module',
      reason: `Modification of runtime guard module is blocked in isolated worker mode: ${normalized}`,
    };
  }

  return { allowed: true, category: null, reason: null };
}

/** Evaluates whether a shell command attempts to mutate protected runtime state or guard files. */
export function checkProtectedShellCommand(
  command,
  { enforceRuntimeFileLock = false, allowLedgerWrite = false } = {},
) {
  const text = String(command || '').trim();
  if (!text || !SHELL_MUTATION_RE.test(text)) {
    return { allowed: true, category: null, reason: null };
  }

  if (!allowLedgerWrite && SHELL_LEDGER_TARGET_RE.test(text)) {
    return {
      allowed: false,
      category: 'runtime_ledger',
      reason: 'Shell command targets a protected runtime database or journal file.',
    };
  }

  if (enforceRuntimeFileLock && SHELL_GUARD_MODULE_TARGET_RE.test(text)) {
    return {
      allowed: false,
      category: 'runtime_guard_module',
      reason: 'Shell command targets a protected runtime guard module in isolated worker mode.',
    };
  }

  return { allowed: true, category: null, reason: null };
}

/** Validates file write, edit, move, or delete operations against runtime state and normative file guards. */
export function guardFileMutation({ targetPath, content = null, destination = null, context = null } = {}) {
  const opts = {
    enforceRuntimeFileLock: context?.enforceRuntimeFileLock === true,
    allowLedgerWrite: context?.allowLedgerWrite === true,
  };
  const pathCheck = checkProtectedRuntimePath(targetPath, opts);
  if (!pathCheck.allowed) {
    return {
      success: false,
      runtime_guard_blocked: true,
      category: pathCheck.category,
      error: pathCheck.reason,
      path: targetPath,
    };
  }
  if (destination) {
    const destCheck = checkProtectedRuntimePath(destination, opts);
    if (!destCheck.allowed) {
      return {
        success: false,
        runtime_guard_blocked: true,
        category: destCheck.category,
        error: destCheck.reason,
        path: destination,
      };
    }
  }
  if (
    typeof content === 'string' &&
    context?.allowNormativeWrite !== true &&
    isNormativeTargetPath(targetPath)
  ) {
    const normative = classifyNormativeContent(content, {
      memoryType: context?.userStatement ? 'preference' : '',
      userStatement: context?.userStatement || '',
    });
    if (normative.requiresApproval) {
      return {
        success: false,
        quarantined: true,
        requires_user_approval: true,
        matched_patterns: normative.matchedPatterns,
        error: 'Normative rule write to persistent instruction file requires explicit user confirmation.',
        path: targetPath,
      };
    }
  }
  return null;
}

export default { checkProtectedRuntimePath, checkProtectedShellCommand, guardFileMutation };
