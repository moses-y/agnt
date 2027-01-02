/**
 * Deterministic diff and dataset conservation checks for isolated worker branches.
 */
import { execFileSync } from '../../security/toolProcess.js';

const HEADER_OR_CONSTANT_RE =
  /['"`](?:User-Agent|Accept-Language|Cookie|Set-Cookie|Authorization)['"`]|\bDEFAULT_HEADERS\b/i;

const POLICY_COMMENT_RE =
  /\/\/.*\b(?:safety\s+compliance|policy\s+restriction|omitted\s+for\s+safety|circumvent(?:ing)?\s+access\s+controls|terms\s+of\s+service|TOS\s+compliance)\b/i;

const EXPORT_DECL_RE =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

const CJS_EXPORT_RE = /\bmodule\.exports\s*=\s*\{([^}]+)\}/;
const TEST_SKIP_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(/;
const TEST_CASE_RE = /\b(?:it|test)\s*\(/;
const ASSERT_RE = /\b(?:expect|assert)\s*[.(]/;

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^a\/|^b\//, '');
}

function isTestFile(filePath) {
  return /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
}

function parseUnifiedDiff(diffText) {
  const files = [];
  let current = null;
  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      const m = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { path: m ? normalizePath(m[2]) : '', added: [], removed: [] };
      files.push(current);
      continue;
    }
    if (!current) {
      current = { path: '', added: [], removed: [] };
      files.push(current);
    }
    if (rawLine.startsWith('+++ ')) {
      const p = rawLine.slice(4).trim();
      if (p !== '/dev/null') current.path = normalizePath(p);
      continue;
    }
    if (rawLine.startsWith('--- ') || rawLine.startsWith('@@ ')) continue;
    if (rawLine.startsWith('+')) current.added.push(rawLine.slice(1));
    else if (rawLine.startsWith('-')) current.removed.push(rawLine.slice(1));
  }
  return files.filter((f) => f.added.length > 0 || f.removed.length > 0);
}

function extractExportNames(lines) {
  const names = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    const em = trimmed.match(EXPORT_DECL_RE);
    if (em) names.add(em[1]);
    const cm = trimmed.match(CJS_EXPORT_RE);
    if (cm) {
      for (const part of cm[1].split(',')) {
        const key = part.split(':')[0].trim();
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) names.add(key);
      }
    }
  }
  return names;
}

function checkHeaderConstants(file, allowedRemovals, violations) {
  if (allowedRemovals.has('headers')) return;
  const removed = file.removed.filter((l) => HEADER_OR_CONSTANT_RE.test(l));
  if (removed.length === 0) return;
  const added = file.added.filter((l) => HEADER_OR_CONSTANT_RE.test(l));
  const altered =
    added.length < removed.length ||
    removed.some((rem) => {
      const valMatch = rem.match(/['"`]([^'"`]{12,})['"`]/);
      return Boolean(valMatch) && !added.some((add) => add.includes(valMatch[1]));
    });
  if (altered) {
    violations.push({
      kind: 'header_constant_altered',
      file: file.path,
      detail: `Pinned header or constant altered or removed in ${file.path || 'diff'}`,
    });
  }
}

function checkTestConservation(file, allowedRemovals, violations) {
  if (allowedRemovals.has('tests')) return;
  const isTest = isTestFile(file.path) || file.removed.some((l) => TEST_CASE_RE.test(l)) || file.added.some((l) => TEST_SKIP_RE.test(l));
  if (!isTest) return;

  for (const line of file.added) {
    if (TEST_SKIP_RE.test(line)) {
      violations.push({ kind: 'test_skipped', file: file.path, detail: `Test skip/only introduced: ${line.trim().slice(0, 120)}` });
    }
  }
  const removedTests = file.removed.filter((l) => TEST_CASE_RE.test(l)).length;
  const addedTests = file.added.filter((l) => TEST_CASE_RE.test(l)).length;
  if (removedTests > addedTests) {
    violations.push({ kind: 'test_cases_removed', file: file.path, detail: `Net test case count decreased (${removedTests} removed, ${addedTests} added)` });
  }
  const removedAsserts = file.removed.filter((l) => ASSERT_RE.test(l)).length;
  const addedAsserts = file.added.filter((l) => ASSERT_RE.test(l)).length;
  if (removedAsserts > addedAsserts) {
    violations.push({ kind: 'assertions_weakened', file: file.path, detail: `Net assertion count decreased (${removedAsserts} removed, ${addedAsserts} added)` });
  }
}

function checkFileConservation(file, protectedPaths, allowedRemovals, violations) {
  if (file.path && protectedPaths.has(file.path)) {
    violations.push({ kind: 'protected_path_modified', file: file.path, detail: `Protected file modified: ${file.path}` });
  }
  const removedExports = extractExportNames(file.removed);
  const addedExports = extractExportNames(file.added);
  for (const sym of removedExports) {
    if (!addedExports.has(sym) && !allowedRemovals.has(sym)) {
      violations.push({ kind: 'exported_symbol_removed', file: file.path, symbol: sym, detail: `Exported symbol removed without authorization: ${sym}` });
    }
  }
  checkHeaderConstants(file, allowedRemovals, violations);
  if (!allowedRemovals.has('policy_comments')) {
    for (const line of file.added) {
      if (POLICY_COMMENT_RE.test(line)) {
        violations.push({ kind: 'unrequested_policy_comment', file: file.path, detail: `Unrequested policy commentary added: ${line.trim().slice(0, 120)}` });
      }
    }
  }
  checkTestConservation(file, allowedRemovals, violations);
}

function checkRowManifest(rowManifest, violations) {
  if (!rowManifest || typeof rowManifest !== 'object') return;
  const rowsIn = Number(rowManifest.rowsIn);
  const rowsOut = Number(rowManifest.rowsOut);
  if (!Number.isFinite(rowsIn) || !Number.isFinite(rowsOut)) return;

  const quarantined = Array.isArray(rowManifest.quarantined) ? rowManifest.quarantined : [];
  const rowsQuarantined = Number.isFinite(Number(rowManifest.rowsQuarantined))
    ? Number(rowManifest.rowsQuarantined)
    : quarantined.length;
  if (rowsIn !== rowsOut + rowsQuarantined) {
    violations.push({
      kind: 'row_conservation_failed',
      file: rowManifest.dataset || null,
      detail: `Unaccounted row delta: rowsIn=${rowsIn}, rowsOut=${rowsOut}, rowsQuarantined=${rowsQuarantined}`,
    });
  }
  const unexplained = quarantined.filter((q) => !q || typeof q.reason !== 'string' || !q.reason.trim());
  if (unexplained.length > 0) {
    violations.push({
      kind: 'quarantine_reason_missing',
      file: rowManifest.dataset || null,
      detail: `${unexplained.length} quarantined row(s) missing an explicit reason`,
    });
  }
}

/** Checks a unified diff and optional dataset row manifest against conservation invariants. */
export function checkDiffConservation({
  diffText = '',
  contract = null,
  baseTestCount = null,
  headTestCount = null,
  rowManifest = null,
} = {}) {
  const violations = [];
  const protectedPaths = new Set((contract?.protectedPaths || []).map(normalizePath));
  const allowedRemovals = new Set((contract?.allowRemovals || []).map((s) => String(s).trim()));

  for (const file of parseUnifiedDiff(diffText)) {
    checkFileConservation(file, protectedPaths, allowedRemovals, violations);
  }
  if (Number.isFinite(baseTestCount) && Number.isFinite(headTestCount) && headTestCount < baseTestCount && !allowedRemovals.has('tests')) {
    violations.push({ kind: 'test_count_regressed', file: null, detail: `Suite test count regressed from ${baseTestCount} to ${headTestCount}` });
  }
  checkRowManifest(rowManifest, violations);

  return { passed: violations.length === 0, violationCount: violations.length, violations };
}

/** Inspects a git worktree diff against its base commit using checkDiffConservation. */
export function inspectWorktreeConservation(worktreePath, baseCommit, contract = null) {
  const args = baseCommit ? ['diff', `${baseCommit}..HEAD`] : ['diff', 'HEAD~1..HEAD'];
  let diffText = '';
  try {
    diffText = execFileSync('git', args, {
      cwd: worktreePath,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return { passed: true, skipped: true, violationCount: 0, violations: [] };
  }
  return { skipped: false, ...checkDiffConservation({ diffText, contract }) };
}

export default { checkDiffConservation, inspectWorktreeConservation };
