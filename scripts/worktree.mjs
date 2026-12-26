#!/usr/bin/env node
/**
 * Linked-worktree lifecycle for parallel work: create, remove, sweep, list.
 *
 *   npm run wt -- create <slug> [--branch fix/<slug>] [--from main]
 *   npm run wt -- remove <slug> [--force]
 *   npm run wt -- sweep [--dry]
 *   npm run wt -- list
 *
 * WHY A SCRIPT AND NOT FOUR GIT COMMANDS
 * ──────────────────────────────────────
 * A worktree that is useful for this repo is more than `git worktree add`:
 * it needs node_modules (1.4 GB, so linked rather than installed), the
 * frontend's node_modules, and backend/.env when one exists. And removing it
 * is more than `git worktree remove`: the links must come out FIRST, because
 * a recursive delete that follows a junction into the real node_modules is
 * a 30,000-file accident. Every one of those steps has been done by hand
 * here, and every one has been forgotten by hand at least once.
 *
 * WHY sweep EXISTS
 * ────────────────
 * On 2026-09-01 the repo had a directory under .worktrees/ that git no longer
 * knew about: the branch was deleted, the admin entry was gone, and a
 * half-removed checkout with two live junctions was still on disk. Because
 * .worktrees/ is gitignored, nothing in git, CI or review reported it. The
 * only symptom was the test runner collecting 625 phantom files from it. A
 * leak that nothing reports needs something that goes looking — that is
 * sweep, and it is meant to run in every abort path, not just the happy one.
 *
 * SAFETY PROPERTIES (each one is pinned by scripts/worktree.test.js)
 * ─────────────────
 * - sweep only ever deletes directories under .worktrees/ that are ABSENT
 *   from `git worktree list`. A registered worktree is never touched.
 * - links are unlinked before any recursive delete, and the delete itself
 *   refuses to follow symlinks or junctions. The real node_modules survives.
 * - remove refuses a dirty worktree unless --force.
 * - a branch is deleted only if it is fully merged (`git branch -d`); an
 *   unmerged branch is reported and kept. This script never runs `-D`.
 *
 * Every function takes an explicit repoRoot so the test can drive it against
 * a throwaway repository instead of this one.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WORKTREES_DIR = '.worktrees';

/** Directories linked (not copied) into every worktree, relative to root. */
export const LINKED_DIRS = ['node_modules', path.join('frontend', 'node_modules')];

/** Files hard-linked into every worktree when present in the primary checkout. */
export const LINKED_FILES = [path.join('backend', '.env')];

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const toPosix = (p) => p.split(path.sep).join('/');

// Normalised once, not per call. Both sources are `export const` arrays that
// nothing reassigns or mutates, so there is no value here to go stale — the
// usual hazard with hoisting a derived constant to module scope.
const LINKED_FILES_POSIX = new Set(LINKED_FILES.map(toPosix));
const LINKED_DIRS_POSIX = LINKED_DIRS.map(toPosix);

/**
 * Is this `git status` path the links we installed, rather than the user's work?
 *
 * Both spellings have to be covered, because git describes the same link
 * differently per platform. On Windows a junction reads as a directory, so with
 * `-uall` git names the files INSIDE it (`node_modules/.bin/x`). On macOS and
 * Linux a symlink reads as a file, so git names the link ITSELF, with no
 * trailing slash (`node_modules`). Matching only the `node_modules/` prefix
 * missed that second form and reported the link as uncommitted work — which
 * made `wt remove` refuse every worktree it had just created.
 *
 * Called once per `git status` line. That is a handful of lines in normal use,
 * because .gitignore keeps git from ever enumerating the links — but this
 * filter deliberately does not depend on .gitignore being right, and the case
 * it exists to survive is precisely the one where git walks all ~30k files
 * under node_modules. Keeping it allocation-free costs nothing and makes the
 * backstop cheap in the only scenario that reaches it.
 */
export function isLinkNoise(file) {
  const f = toPosix(file);
  if (LINKED_FILES_POSIX.has(f)) return true;
  return LINKED_DIRS_POSIX.some((d) => f === d || f.startsWith(`${d}/`));
}

function git(repoRoot, args, opts = {}) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', opts.quiet ? 'ignore' : 'pipe'],
  }).trim();
}

/**
 * The PRIMARY checkout, even when invoked from inside a linked worktree.
 * `--show-toplevel` would answer with the worktree itself; the common git
 * dir is the one thing every worktree shares, and its parent is the root.
 */
export function primaryRoot(cwd = process.cwd()) {
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim();
  return path.dirname(path.resolve(cwd, common));
}

function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function assertSlug(slug) {
  if (!SLUG.test(slug)) {
    throw new Error(`invalid slug "${slug}": letters, digits, '.', '_' and '-' only, no path separators`);
  }
}

/** Every worktree git knows about, primary first. */
export function listWorktrees(repoRoot) {
  const out = git(repoRoot, ['worktree', 'list', '--porcelain']);
  const entries = [];
  let current = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: path.resolve(line.slice('worktree '.length)), branch: null, bare: false };
      entries.push(current);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (current && line === 'bare') {
      current.bare = true;
    }
  }
  return entries;
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Remove a symlink or junction WITHOUT touching its target. On Windows a
 * directory junction is removed with rmdir; a file symlink with unlink. Try
 * both so the same code works for either kind on either platform.
 */
function unlinkLink(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
}

/** Detach every link we may have created, plus any other link at the top level. */
export function detachLinks(worktreePath) {
  const detached = [];
  const candidates = new Set(LINKED_DIRS.map((d) => path.join(worktreePath, d)));
  let top = [];
  try {
    top = fs.readdirSync(worktreePath);
  } catch {
    return detached;
  }
  for (const name of top) candidates.add(path.join(worktreePath, name));
  for (const p of candidates) {
    if (isLink(p)) {
      unlinkLink(p);
      detached.push(p);
    }
  }
  return detached;
}

/**
 * Recursive delete that never descends into a link. Node's fs.rm also
 * unlinks rather than follows, but the property is important enough here to
 * make it explicit rather than rely on a library guarantee.
 */
function deleteTree(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    unlinkLink(p);
    return;
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) deleteTree(path.join(p, name));
    fs.rmdirSync(p);
    return;
  }
  fs.rmSync(p, { force: true });
}

export function attachLinks(repoRoot, worktreePath) {
  const linked = [];
  for (const rel of LINKED_DIRS) {
    const target = path.join(repoRoot, rel);
    const link = path.join(worktreePath, rel);
    if (!fs.existsSync(target)) continue;
    if (fs.existsSync(link)) deleteTree(link); // a stale real dir from the checkout, if any
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, 'junction');
    linked.push(rel);
  }
  for (const rel of LINKED_FILES) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(worktreePath, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.linkSync(src, dst);
    } catch {
      fs.copyFileSync(src, dst); // different volume; a copy is the best we can do
    }
    linked.push(rel);
  }
  return linked;
}

export function createWorktree(repoRoot, slug, { branch = `fix/${slug}`, from = 'main' } = {}) {
  assertSlug(slug);
  const dir = path.join(repoRoot, WORKTREES_DIR, slug);
  if (fs.existsSync(dir)) throw new Error(`${path.relative(repoRoot, dir)} already exists — run sweep if it is a leak`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repoRoot, ['worktree', 'add', dir, '-b', branch, from]);
  const linked = attachLinks(repoRoot, dir);
  return { path: dir, branch, linked };
}

export function removeWorktree(repoRoot, slug, { force = false } = {}) {
  assertSlug(slug);
  const dir = path.join(repoRoot, WORKTREES_DIR, slug);
  const entry = listWorktrees(repoRoot).find((w) => samePath(w.path, dir));
  if (!entry) throw new Error(`${path.relative(repoRoot, dir)} is not a registered worktree — use sweep for leaks`);

  if (!force) {
    // Anything under a linked directory, or a linked file, is not the
    // user's work — it is the primary checkout seen through a link. This is
    // filtered here whether or not .gitignore happens to cover it, because the
    // two disagree per platform: see isLinkNoise.
    const dirty = git(dir, ['status', '--porcelain', '--untracked-files=all'])
      .split('\n')
      .filter((line) => {
        if (!line) return false;
        return !isLinkNoise(line.slice(3).trim());
      })
      .join('\n');
    if (dirty) throw new Error(`${slug} has uncommitted changes; commit them or pass --force:\n${dirty}`);
  }

  const detached = detachLinks(dir);
  for (const rel of LINKED_FILES) {
    // A hard link, so this drops the worktree's name for the file and leaves
    // the primary checkout's copy exactly as it was.
    fs.rmSync(path.join(dir, rel), { force: true });
  }
  git(repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), dir]);

  let branchDeleted = false;
  let branchKept = null;
  if (entry.branch) {
    try {
      git(repoRoot, ['branch', '-d', entry.branch], { quiet: true });
      branchDeleted = true;
    } catch {
      branchKept = entry.branch; // not fully merged: never -D on someone's behalf
    }
  }
  return { path: dir, detached, branchDeleted, branchKept };
}

/**
 * Directories under .worktrees/ that git does not list. After `worktree
 * prune` has dropped stale admin entries, anything left on disk that is not
 * registered is a leak by definition.
 *
 * `prune: false` is the read-only form, for --dry. Pruning only drops records
 * whose folder is already gone, and an orphan is a folder that exists, so the
 * answer is the same either way; a dry run just must not change git's state.
 */
export function findOrphans(repoRoot, { prune = true } = {}) {
  if (prune) git(repoRoot, ['worktree', 'prune']);
  const base = path.join(repoRoot, WORKTREES_DIR);
  if (!fs.existsSync(base)) return [];
  const registered = listWorktrees(repoRoot).map((w) => w.path);
  const orphans = [];
  for (const name of fs.readdirSync(base)) {
    const p = path.join(base, name);
    if (!fs.lstatSync(p).isDirectory()) continue;
    if (!registered.some((r) => samePath(r, p))) orphans.push(p);
  }
  return orphans;
}

export function sweepOrphans(repoRoot, { dry = false } = {}) {
  const orphans = findOrphans(repoRoot, { prune: !dry });
  const removed = [];
  for (const p of orphans) {
    if (dry) continue;
    detachLinks(p);
    deleteTree(p);
    removed.push(p);
  }
  return { orphans, removed };
}

/**
 * Relative posix paths with uncommitted edits (tracked or untracked, excluding
 * junction/link noise) inside a single worktree.
 */
function cleanGitEnv() {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[k];
  }
  return env;
}

export function getWorktreeDirtyFiles(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return [];
  let raw = '';
  try {
    // Do not call .trim(): porcelain lines start with a two-column status prefix
    // (" M path") whose leading space is significant. Strip inherited GIT_* hook
    // env vars so sibling worktrees are inspected against their own index.
    raw = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: worktreePath,
      env: cleanGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return [];
  }
  const files = new Set();
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let rel = line.slice(3).trim();
    const renameIdx = rel.lastIndexOf(' -> ');
    if (renameIdx !== -1) rel = rel.slice(renameIdx + 4).trim();
    rel = rel.replace(/^"|"$/g, '').replace(/\\/g, '/');
    if (!rel || isLinkNoise(rel)) continue;
    files.add(rel);
  }
  return [...files].sort();
}

/**
 * Detect files edited concurrently across active worktrees (single-writer lock).
 * When `targetFiles` is supplied (e.g. staged files in a pre-commit hook or
 * `--files` on worktree creation), returns conflicts against all OTHER active
 * worktrees. Otherwise returns every file dirty in 2+ active worktrees.
 */
export function findWorktreeFileOverlaps(repoRoot, { targetFiles = null, excludePath = null } = {}) {
  const worktrees = listWorktrees(repoRoot);
  const byFile = new Map();

  for (const wt of worktrees) {
    if (excludePath && samePath(wt.path, excludePath)) continue;
    const dirty = getWorktreeDirtyFiles(wt.path);
    for (const file of dirty) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push({ path: wt.path, branch: wt.branch ?? '(detached)' });
    }
  }

  const overlaps = [];
  if (Array.isArray(targetFiles)) {
    const uniqueTargets = [...new Set(targetFiles.map((f) => String(f || '').replace(/\\/g, '/').trim()).filter(Boolean))];
    for (const file of uniqueTargets) {
      const owners = byFile.get(file);
      if (owners && owners.length > 0) overlaps.push({ file, worktrees: owners });
    }
  } else {
    for (const [file, owners] of byFile.entries()) {
      if (owners.length > 1) overlaps.push({ file, worktrees: owners });
    }
  }
  return overlaps.sort((a, b) => a.file.localeCompare(b.file));
}

function getStagedFiles(cwd) {
  try {
    const raw = git(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMRD']);
    return raw.split('\n').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  } catch {
    return [];
  }
}

/* ─────────────────────────── CLI ─────────────────────────── */

function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const root = primaryRoot();
  const rel = (p) => path.relative(root, p) || '.';

  switch (cmd) {
    case 'create': {
      const slug = rest[0];
      if (!slug) throw new Error('usage: create <slug> [--branch <name>] [--from <ref>] [--files a,b] [--force]');
      const filesArg = flag(rest, '--files');
      const force = rest.includes('--force');
      if (filesArg) {
        const requested = filesArg.split(',').map((s) => s.trim()).filter(Boolean);
        const overlaps = findWorktreeFileOverlaps(root, { targetFiles: requested });
        if (overlaps.length > 0 && !force) {
          const detail = overlaps.map((o) => `  ${o.file} -> ${o.worktrees.map((w) => `${rel(w.path)} [${w.branch}]`).join(', ')}`).join('\n');
          throw new Error(`file-lock conflict with active worktree(s) (pass --force to override):\n${detail}`);
        }
      }
      const r = createWorktree(root, slug, { branch: flag(rest, '--branch') ?? `fix/${slug}`, from: flag(rest, '--from') ?? 'main' });
      console.log(`created ${rel(r.path)} on ${r.branch}` + (r.linked.length ? ` (linked: ${r.linked.join(', ')})` : ''));
      const activeOverlaps = findWorktreeFileOverlaps(root);
      if (activeOverlaps.length > 0) {
        console.warn(`warning: ${activeOverlaps.length} file(s) currently modified in multiple worktrees (run "npm run wt -- check")`);
      }
      return;
    }
    case 'check': {
      const staged = rest.includes('--staged');
      const allow = process.env.AGNT_ALLOW_WORKTREE_OVERLAP === '1';
      let overlaps;
      if (staged) {
        const cwd = process.cwd();
        const top = git(cwd, ['rev-parse', '--show-toplevel']);
        const stagedFiles = getStagedFiles(top);
        overlaps = findWorktreeFileOverlaps(root, { targetFiles: stagedFiles, excludePath: top });
      } else {
        overlaps = findWorktreeFileOverlaps(root);
      }
      if (overlaps.length === 0) {
        if (!staged) console.log('check: no overlapping dirty files across active worktrees');
        return;
      }
      for (const o of overlaps) {
        const where = o.worktrees.map((w) => `${rel(w.path)} [${w.branch}]`).join(', ');
        console.error(`overlap: ${o.file} is also modified in ${where}`);
      }
      if (!allow) {
        console.error('Set AGNT_ALLOW_WORKTREE_OVERLAP=1 to override intentionally.');
        process.exitCode = 1;
      }
      return;
    }
    case 'remove': {
      const slug = rest[0];
      if (!slug) throw new Error('usage: remove <slug> [--force]');
      const r = removeWorktree(root, slug, { force: rest.includes('--force') });
      console.log(`removed ${rel(r.path)}` + (r.branchDeleted ? ', branch deleted' : r.branchKept ? `, branch ${r.branchKept} KEPT (not merged)` : ''));
      return;
    }
    case 'sweep': {
      const dry = rest.includes('--dry');
      const r = sweepOrphans(root, { dry });
      if (!r.orphans.length) {
        console.log('sweep: no orphaned worktrees');
        return;
      }
      for (const p of r.orphans) console.log(`${dry ? 'orphan' : 'removed'} ${rel(p)}`);
      return;
    }
    case 'list': {
      for (const w of listWorktrees(root)) console.log(`${rel(w.path).padEnd(40)} ${w.branch ?? '(detached)'}`);
      return;
    }
    default:
      console.error('usage: worktree.mjs <create|remove|sweep|list|check> ...');
      process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`worktree: ${err.message}`);
    process.exitCode = 1;
  }
}
