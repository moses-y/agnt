/**
 * worktreeIsolation.js — per-worker Git worktree lifecycle, deterministic gate,
 * and merge-forward reconciliation for parallel coding subagents and goal tasks.
 */

import { execFileSync, spawn } from '../../security/toolProcess.js';
import fs from 'node:fs';
import { inspectWorktreeConservation } from './diffConservation.js';
import path from 'node:path';
import crypto from 'node:crypto';

export const SWARM_WORKTREES_DIR = '.worktrees';
export const LINKED_DIRS = Object.freeze(['node_modules', path.join('frontend', 'node_modules')]);
export const LINKED_FILES = Object.freeze([path.join('backend', '.env')]);

const toPosix = (p) => String(p || '').split(path.sep).join('/');
const LINKED_FILES_POSIX = new Set(LINKED_FILES.map(toPosix));
const LINKED_DIRS_POSIX = LINKED_DIRS.map(toPosix);

const MAX_DIFF_CHARS = 32_000;
const MAX_GATE_OUTPUT_CHARS = 8_000;

export function isLinkNoise(file) {
  const f = toPosix(file).replace(/^\.\//, '');
  if (LINKED_FILES_POSIX.has(f)) return true;
  return LINKED_DIRS_POSIX.some((d) => f === d || f.startsWith(`${d}/`));
}

export function sanitizeSlug(raw, fallback = 'worker') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/[-.]+$/, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function git(cwd, args, { allowFail = false, trim = true } = {}) {
  try {
    const raw = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      ok: true,
      stdout: trim ? raw.trim() : raw.replace(/[\r\n]+$/, ''),
      stderr: '',
    };
  } catch (error) {
    if (!allowFail) throw error;
    const rawOut = String(error?.stdout || '');
    return {
      ok: false,
      stdout: trim ? rawOut.trim() : rawOut.replace(/[\r\n]+$/, ''),
      stderr: String(error?.stderr || error?.message || '').trim(),
      status: error?.status ?? 1,
    };
  }
}

export function detectGitRepo(dir) {
  if (!dir || typeof dir !== 'string') return null;
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) return null;
  const stat = fs.statSync(resolved);
  const probeDir = stat.isDirectory() ? resolved : path.dirname(resolved);
  const res = git(probeDir, ['rev-parse', '--git-common-dir'], { allowFail: true });
  if (!res.ok || !res.stdout) return null;
  return path.dirname(path.resolve(probeDir, res.stdout));
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function unlinkLink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
}

export function detachLinks(worktreePath) {
  const detached = [];
  if (!worktreePath || !fs.existsSync(worktreePath)) return detached;
  const candidates = new Set(LINKED_DIRS.map((d) => path.join(worktreePath, d)));
  try {
    for (const name of fs.readdirSync(worktreePath)) {
      candidates.add(path.join(worktreePath, name));
    }
  } catch {
    return detached;
  }
  for (const p of candidates) {
    if (isLink(p)) {
      unlinkLink(p);
      detached.push(p);
    }
  }
  return detached;
}

export function linkProjectDeps(repoRoot, worktreePath) {
  const linked = [];
  for (const rel of LINKED_DIRS) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreePath, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(rel);
    } catch {
      // Non-fatal if junctions/symlinks are unavailable.
    }
  }
  for (const rel of LINKED_FILES) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreePath, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.linkSync(src, dst);
      linked.push(rel);
    } catch {
      // Ignore cross-device or missing-file failures.
    }
  }
  return linked;
}

export function provisionWorkerWorktree({
  repoRoot,
  slug = 'worker',
  baseRef = 'HEAD',
  branchPrefix = 'swarm/',
} = {}) {
  const root = detectGitRepo(repoRoot);
  if (!root) throw new Error(`Not a Git repository: ${repoRoot}`);

  const suffix = crypto.randomBytes(3).toString('hex');
  const safeSlug = `${sanitizeSlug(slug, 'worker')}-${suffix}`;
  const worktreesBase = path.join(root, SWARM_WORKTREES_DIR);
  fs.mkdirSync(worktreesBase, { recursive: true });

  const worktreePath = path.join(worktreesBase, `swarm-${safeSlug}`);
  const branch = `${branchPrefix}${safeSlug}`;
  const baseCommit = git(root, ['rev-parse', baseRef]).stdout;

  git(root, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
  const linked = linkProjectDeps(root, worktreePath);

  return { path: worktreePath, branch, baseRef, baseCommit, repoRoot: root, slug: safeSlug, linked };
}

export function parsePorcelainStatus(porcelain) {
  const changed = [];
  const untracked = [];
  for (const rawLine of String(porcelain || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    let file = rawLine.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ').pop().trim();
    if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
    if (!file || isLinkNoise(file)) continue;
    if (code === '??') untracked.push(file);
    else changed.push(file);
  }
  return { changed, untracked };
}

export function inspectWorktree(worktreePath, baseRef = null) {
  const statusRes = git(worktreePath, ['status', '--porcelain=v1', '-uall'], { allowFail: true, trim: false });
  const { changed, untracked } = parsePorcelainStatus(statusRes.stdout);
  const headCommit = git(worktreePath, ['rev-parse', 'HEAD'], { allowFail: true }).stdout || null;

  let aheadCount = 0;
  let committedFiles = [];
  let diffStat = '';
  let diff = '';

  if (baseRef) {
    const revCount = git(worktreePath, ['rev-list', '--count', `${baseRef}..HEAD`], { allowFail: true });
    aheadCount = revCount.ok ? Number.parseInt(revCount.stdout, 10) || 0 : 0;
    const nameOnly = git(worktreePath, ['diff', '--name-only', baseRef], { allowFail: true });
    if (nameOnly.ok && nameOnly.stdout) {
      committedFiles = nameOnly.stdout.split(/\r?\n/).map((f) => f.trim()).filter((f) => f && !isLinkNoise(f));
    }
    diffStat = git(worktreePath, ['diff', '--stat', baseRef], { allowFail: true }).stdout;
    diff = git(worktreePath, ['diff', baseRef], { allowFail: true }).stdout;
  } else {
    diffStat = git(worktreePath, ['diff', '--stat'], { allowFail: true }).stdout;
    diff = git(worktreePath, ['diff'], { allowFail: true }).stdout;
  }

  const allChangedFiles = [...new Set([...committedFiles, ...changed, ...untracked])];
  const clippedDiff = diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n...[diff truncated at ${MAX_DIFF_CHARS} chars]`
    : diff;

  return {
    clean: changed.length === 0 && untracked.length === 0,
    hasWork: allChangedFiles.length > 0 || aheadCount > 0,
    changedFiles: allChangedFiles,
    untrackedFiles: untracked,
    aheadCount,
    headCommit,
    diffStat,
    diff: clippedDiff,
  };
}

export function commitWorktreeChanges(worktreePath, message = 'swarm worker changes') {
  const statusRes = git(worktreePath, ['status', '--porcelain=v1', '-uall'], { allowFail: true, trim: false });
  const { changed, untracked } = parsePorcelainStatus(statusRes.stdout);
  const files = [...new Set([...changed, ...untracked])];
  if (files.length === 0) {
    return {
      committed: false,
      commitHash: git(worktreePath, ['rev-parse', 'HEAD'], { allowFail: true }).stdout || null,
      changedFiles: [],
    };
  }

  git(worktreePath, ['add', '--', ...files]);
  const staged = git(worktreePath, ['diff', '--cached', '--name-only'], { allowFail: true }).stdout;
  if (!staged) {
    return {
      committed: false,
      commitHash: git(worktreePath, ['rev-parse', 'HEAD'], { allowFail: true }).stdout || null,
      changedFiles: [],
    };
  }

  git(worktreePath, ['commit', '-m', message]);
  const commitHash = git(worktreePath, ['rev-parse', 'HEAD']).stdout;
  return { committed: true, commitHash, changedFiles: files };
}

function defaultCommandRunner(command, { cwd, timeoutMs, signal }) {
  return new Promise((resolve) => {
    const started = Date.now();
    if (signal?.aborted) {
      resolve({ command, ok: false, code: -1, stdout: '', stderr: 'Aborted', durationMs: 0 });
      return;
    }

    const child = spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (ok, code, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const outText = stdout.length > MAX_GATE_OUTPUT_CHARS ? `${stdout.slice(0, MAX_GATE_OUTPUT_CHARS)}\n...[truncated]` : stdout;
      const errRaw = extraErr ? `${stderr}\n${extraErr}`.trim() : stderr;
      const errText = errRaw.length > MAX_GATE_OUTPUT_CHARS ? `${errRaw.slice(0, MAX_GATE_OUTPUT_CHARS)}\n...[truncated]` : errRaw;
      resolve({ command, ok, code, stdout: outText.trim(), stderr: errText.trim(), durationMs: Date.now() - started });
    };

    const onAbort = () => {
      try { child.kill(); } catch { /* ignore */ }
      finish(false, -1, 'Aborted');
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish(false, -1, `Timed out after ${timeoutMs}ms`);
      }, timeoutMs)
      : null;

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => finish(false, -1, err.message));
    child.on('close', (code) => finish(code === 0, code ?? -1));
  });
}

export async function runDeterministicGate(
  worktreePath,
  { commands = [], timeoutMs = 120_000, signal = null, failFast = true, runner = null } = {},
) {
  const list = (Array.isArray(commands) ? commands : []).map((c) => String(c || '').trim()).filter(Boolean);
  if (list.length === 0) return { passed: true, skipped: true, results: [] };

  const exec = typeof runner === 'function' ? runner : defaultCommandRunner;
  const results = [];
  let passed = true;

  for (const command of list) {
    const res = await exec(command, { cwd: worktreePath, timeoutMs, signal });
    results.push(res);
    if (!res.ok) {
      passed = false;
      if (failFast) break;
    }
  }

  return { passed, skipped: false, results };
}

export function removeWorkerWorktree(
  repoRoot,
  worktreePath,
  { branch = null, force = false, deleteBranch = false, forceDeleteBranch = false } = {},
) {
  const root = detectGitRepo(repoRoot) || repoRoot;
  detachLinks(worktreePath);

  const removeArgs = force ? ['worktree', 'remove', '--force', worktreePath] : ['worktree', 'remove', worktreePath];
  const removed = git(root, removeArgs, { allowFail: true });
  git(root, ['worktree', 'prune'], { allowFail: true });

  let branchDeleted = false;
  if (deleteBranch && branch) {
    const del = git(root, ['branch', forceDeleteBranch ? '-D' : '-d', branch], { allowFail: true });
    branchDeleted = del.ok;
  }

  return {
    removed: removed.ok || !fs.existsSync(worktreePath),
    branchDeleted,
    error: removed.ok ? null : removed.stderr || null,
  };
}

function summarizeGateFailure(gate) {
  return gate.results
    .filter((r) => !r.ok)
    .map((r) => `${r.command}: ${r.stderr || r.stdout || `exit ${r.code}`}`)
    .join('; ');
}

async function reconcileSingleWorker(worker, opts) {
  const {
    repoRoot,
    gateCommands,
    cleanupMerged,
    deleteMergedBranches,
    gateTimeoutMs,
    signal,
    runner,
    enforceConservation = false,
    contract = null,
  } = opts;
  const id = worker.id || worker.label || worker.branch;
  const label = worker.label || id;
  const wtPath = worker.worktreePath;
  const branch = worker.branch;

  if (!wtPath || !fs.existsSync(wtPath)) {
    return { outcome: { id, branch, status: 'missing', error: 'Worktree path does not exist' } };
  }

  const commitRes = commitWorktreeChanges(wtPath, `swarm(${sanitizeSlug(label, 'task')}): apply worker changes`);
  const inspection = inspectWorktree(wtPath, worker.baseCommit || null);

  if (!inspection.hasWork && !commitRes.committed) {
    if (cleanupMerged) removeWorkerWorktree(repoRoot, wtPath, { branch, force: true, deleteBranch: deleteMergedBranches });
    return { outcome: { id, branch, status: 'no_changes', changedFiles: [] } };
  }

  const activeContract = worker.contract || contract || null;
  if (enforceConservation || activeContract) {
    const conservation = inspectWorktreeConservation(wtPath, worker.baseCommit || null, activeContract);
    if (!conservation.passed) {
      const reason = conservation.violations.map((v) => v.detail).join('; ');
      return {
        outcome: { id, branch, worktreePath: wtPath, status: 'conservation_failed', changedFiles: inspection.changedFiles, conservation },
        followUp: { type: 'conservation_failure', workerId: id, branch, worktreePath: wtPath, reason, violations: conservation.violations },
      };
    }
  }

  const gate = await runDeterministicGate(wtPath, { commands: gateCommands, timeoutMs: gateTimeoutMs, signal, runner });
  if (!gate.passed) {
    return {
      outcome: { id, branch, worktreePath: wtPath, status: 'gate_failed', changedFiles: inspection.changedFiles, gate },
      followUp: { type: 'gate_failure', workerId: id, branch, worktreePath: wtPath, reason: summarizeGateFailure(gate) },
    };
  }

  const mergeRes = git(repoRoot, ['merge', '--no-edit', branch], { allowFail: true });
  if (!mergeRes.ok) {
    const conflictOut = git(repoRoot, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true }).stdout;
    const conflictFiles = conflictOut ? conflictOut.split(/\r?\n/).filter(Boolean) : [];
    git(repoRoot, ['merge', '--abort'], { allowFail: true });
    return {
      outcome: {
        id, branch, worktreePath: wtPath, status: 'conflict',
        changedFiles: inspection.changedFiles, conflictFiles, error: mergeRes.stderr || mergeRes.stdout || 'Merge conflict',
      },
      followUp: {
        type: 'merge_conflict', workerId: id, branch, worktreePath: wtPath, conflictFiles,
        reason: `Merge conflict in ${conflictFiles.join(', ') || 'working tree'}`,
      },
    };
  }

  const cleanup = cleanupMerged
    ? removeWorkerWorktree(repoRoot, wtPath, { branch, force: false, deleteBranch: deleteMergedBranches })
    : null;

  return {
    mergedBranch: branch,
    outcome: {
      id, branch, status: 'merged', changedFiles: inspection.changedFiles,
      commitHash: commitRes.commitHash || inspection.headCommit, gate, cleanup,
    },
  };
}

export async function reconcileWorktrees({
  repoRoot,
  workers = [],
  gateCommands = [],
  cleanupMerged = true,
  deleteMergedBranches = true,
  gateTimeoutMs = 120_000,
  signal = null,
  runner = null,
  enforceConservation = false,
  contract = null,
} = {}) {
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    throw new Error(`Invalid target repository path: ${repoRoot}`);
  }

  const outcomes = [];
  const mergedBranches = [];
  const followUpCandidates = [];
  const opts = {
    repoRoot,
    gateCommands,
    cleanupMerged,
    deleteMergedBranches,
    gateTimeoutMs,
    signal,
    runner,
    enforceConservation,
    contract,
  };

  for (const worker of workers) {
    const step = await reconcileSingleWorker(worker, opts);
    outcomes.push(step.outcome);
    if (step.mergedBranch) mergedBranches.push(step.mergedBranch);
    if (step.followUp) followUpCandidates.push(step.followUp);
  }

  const runCombined = mergedBranches.length > 1 && Array.isArray(gateCommands) && gateCommands.length > 0;
  const combinedGate = runCombined
    ? await runDeterministicGate(repoRoot, { commands: gateCommands, timeoutMs: gateTimeoutMs, signal, runner })
    : null;

  return {
    success: followUpCandidates.length === 0 && (!combinedGate || combinedGate.passed),
    mergedCount: mergedBranches.length,
    mergedBranches,
    outcomes,
    followUpCandidates,
    combinedGate,
  };
}

export default {
  SWARM_WORKTREES_DIR,
  LINKED_DIRS,
  LINKED_FILES,
  isLinkNoise,
  sanitizeSlug,
  detectGitRepo,
  detachLinks,
  linkProjectDeps,
  provisionWorkerWorktree,
  parsePorcelainStatus,
  inspectWorktree,
  commitWorktreeChanges,
  runDeterministicGate,
  removeWorkerWorktree,
  reconcileWorktrees,
};
