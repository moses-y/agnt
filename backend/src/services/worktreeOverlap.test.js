import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findWorktreeFileOverlaps } from '../../../scripts/worktree.mjs';

const tmpDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

afterAll(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('worktree single-writer file-overlap check', () => {
  it('flags files edited concurrently across sibling worktrees', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-wt-lock-'));
    tmpDirs.push(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'shared.js'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'other.js'), 'export const b = 1;\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    const wtA = path.join(repo, '.worktrees', 'a');
    const wtB = path.join(repo, '.worktrees', 'b');
    fs.mkdirSync(path.join(repo, '.worktrees'), { recursive: true });
    git(repo, ['worktree', 'add', wtA, '-b', 'fix/a', 'main']);
    git(repo, ['worktree', 'add', wtB, '-b', 'fix/b', 'main']);

    // Edit the same file in both worktrees
    fs.writeFileSync(path.join(wtA, 'shared.js'), 'export const a = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wtB, 'shared.js'), 'export const a = 3;\n', 'utf8');
    fs.writeFileSync(path.join(wtB, 'other.js'), 'export const b = 2;\n', 'utf8');

    const allOverlaps = findWorktreeFileOverlaps(repo);
    expect(allOverlaps.map((o) => o.file)).toEqual(['shared.js']);
    expect(allOverlaps[0].worktrees.length).toBe(2);

    const stagedInB = findWorktreeFileOverlaps(repo, { targetFiles: ['shared.js', 'other.js'], excludePath: wtB });
    expect(stagedInB.map((o) => o.file)).toEqual(['shared.js']);
    expect(stagedInB[0].worktrees[0].branch).toBe('fix/a');

    // Simulate pre-commit hook environment (GIT_INDEX_FILE pointing to wtB)
    const prevIndex = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = path.join(repo, '.git', 'worktrees', 'b', 'index');
    try {
      const stagedUnderHook = findWorktreeFileOverlaps(repo, { targetFiles: ['other.js'], excludePath: wtB });
      expect(stagedUnderHook).toEqual([]);
    } finally {
      if (prevIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = prevIndex;
    }
  }, 20000);
});
