import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectGitRepo,
  isLinkNoise,
  provisionWorkerWorktree,
  inspectWorktree,
  commitWorktreeChanges,
  runDeterministicGate,
  removeWorkerWorktree,
  reconcileWorktrees,
} from './worktreeIsolation.js';

const tempDirs = [];

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-swarm-wt-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktrees/\nnode_modules/\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line1\nline2\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'sentinel.txt'), 'keep-me', 'utf8');
  execFileSync('git', ['add', '.gitignore', 'shared.txt'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup on Windows.
    }
  }
});

describe('worktreeIsolation', () => {
  it('filters linked dependency noise across platform path formats', () => {
    expect(isLinkNoise('node_modules')).toBe(true);
    expect(isLinkNoise('node_modules/pkg/index.js')).toBe(true);
    expect(isLinkNoise('frontend\\node_modules\\vite\\index.js')).toBe(true);
    expect(isLinkNoise('backend/.env')).toBe(true);
    expect(isLinkNoise('src/index.js')).toBe(false);
  });

  it('provisions isolated worktrees, links node_modules, and preserves real node_modules on removal', () => {
    const repo = createTempRepo();
    expect(detectGitRepo(repo)).toBe(path.resolve(repo));

    const wt = provisionWorkerWorktree({ repoRoot: repo, slug: 'Feature Alpha' });
    expect(fs.existsSync(wt.path)).toBe(true);
    expect(wt.branch).toMatch(/^swarm\/feature-alpha-/);
    expect(detectGitRepo(wt.path)).toBe(path.resolve(repo));

    fs.writeFileSync(path.join(wt.path, 'alpha.txt'), 'hello alpha\n', 'utf8');
    const info = inspectWorktree(wt.path, wt.baseCommit);
    expect(info.hasWork).toBe(true);
    expect(info.changedFiles).toContain('alpha.txt');

    const committed = commitWorktreeChanges(wt.path, 'add alpha');
    expect(committed.committed).toBe(true);
    expect(committed.changedFiles).toEqual(['alpha.txt']);

    const removed = removeWorkerWorktree(repo, wt.path, { branch: wt.branch, deleteBranch: false });
    expect(removed.removed).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'node_modules', 'pkg', 'sentinel.txt'), 'utf8')).toBe('keep-me');
  }, 20_000);

  it('merges parallel non-conflicting workers forward after deterministic gate passes', async () => {
    const repo = createTempRepo();
    const w1 = provisionWorkerWorktree({ repoRoot: repo, slug: 'worker-a' });
    const w2 = provisionWorkerWorktree({ repoRoot: repo, slug: 'worker-b' });

    fs.writeFileSync(path.join(w1.path, 'worker-a.txt'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(w2.path, 'worker-b.txt'), 'export const b = 2;\n', 'utf8');

    const calls = [];
    const runner = async (cmd, { cwd }) => {
      calls.push({ cmd, cwd });
      return { command: cmd, ok: true, code: 0, stdout: 'ok', stderr: '', durationMs: 5 };
    };

    const rec = await reconcileWorktrees({
      repoRoot: repo,
      workers: [
        { id: 't1', label: 'A', worktreePath: w1.path, branch: w1.branch, baseCommit: w1.baseCommit },
        { id: 't2', label: 'B', worktreePath: w2.path, branch: w2.branch, baseCommit: w2.baseCommit },
      ],
      gateCommands: ['npm test'],
      runner,
    });

    expect(rec.success).toBe(true);
    expect(rec.mergedCount).toBe(2);
    expect(rec.followUpCandidates).toEqual([]);
    expect(fs.readFileSync(path.join(repo, 'worker-a.txt'), 'utf8')).toContain('a = 1');
    expect(fs.readFileSync(path.join(repo, 'worker-b.txt'), 'utf8')).toContain('b = 2');
    expect(fs.existsSync(w1.path)).toBe(false);
    expect(fs.existsSync(w2.path)).toBe(false);
    expect(calls.length).toBe(3);
  }, 20_000);

  it('quarantines gate failures and cleanly aborts merge conflicts into followUpCandidates', async () => {
    const repo = createTempRepo();
    const w1 = provisionWorkerWorktree({ repoRoot: repo, slug: 'edit-1' });
    const w2 = provisionWorkerWorktree({ repoRoot: repo, slug: 'edit-2' });
    const w3 = provisionWorkerWorktree({ repoRoot: repo, slug: 'bad-gate' });

    fs.writeFileSync(path.join(w1.path, 'shared.txt'), 'worker1-change\nline2\n', 'utf8');
    fs.writeFileSync(path.join(w2.path, 'shared.txt'), 'worker2-conflict\nline2\n', 'utf8');
    fs.writeFileSync(path.join(w3.path, 'broken.txt'), 'syntax error\n', 'utf8');

    const runner = async (cmd, { cwd }) => {
      const isBad = path.resolve(cwd) === path.resolve(w3.path);
      return {
        command: cmd,
        ok: !isBad,
        code: isBad ? 1 : 0,
        stdout: '',
        stderr: isBad ? 'SyntaxError in broken.txt' : '',
        durationMs: 4,
      };
    };

    const rec = await reconcileWorktrees({
      repoRoot: repo,
      workers: [
        { id: 't1', label: 'Edit 1', worktreePath: w1.path, branch: w1.branch, baseCommit: w1.baseCommit },
        { id: 't2', label: 'Edit 2', worktreePath: w2.path, branch: w2.branch, baseCommit: w2.baseCommit },
        { id: 't3', label: 'Bad Gate', worktreePath: w3.path, branch: w3.branch, baseCommit: w3.baseCommit },
      ],
      gateCommands: ['node --check'],
      runner,
    });

    expect(rec.success).toBe(false);
    expect(rec.mergedCount).toBe(1);
    expect(rec.outcomes.map((o) => o.status)).toEqual(['merged', 'conflict', 'gate_failed']);
    expect(rec.followUpCandidates.map((c) => c.type)).toEqual(['merge_conflict', 'gate_failure']);
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(status).toBe('');
    expect(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8')).toContain('worker1-change');

    removeWorkerWorktree(repo, w2.path, { branch: w2.branch, force: true, deleteBranch: false });
    removeWorkerWorktree(repo, w3.path, { branch: w3.branch, force: true, deleteBranch: false });
  }, 20_000);

  it('runDeterministicGate executes real commands and reports pass/fail', async () => {
    const repo = createTempRepo();
    const okGate = await runDeterministicGate(repo, {
      commands: ['node -e "console.log(42)"'],
    });
    expect(okGate.passed).toBe(true);
    expect(okGate.results[0].stdout).toContain('42');

    const failGate = await runDeterministicGate(repo, {
      commands: ['node -e "process.exit(2)"'],
    });
    expect(failGate.passed).toBe(false);
    expect(failGate.results[0].code).toBe(2);
  }, 20_000);
});
