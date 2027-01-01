import { describe, it, expect } from 'vitest';
import { checkDiffConservation } from './diffConservation.js';

describe('diffConservation', () => {
  it('passes clean refactors that preserve exports, headers, and tests', () => {
    const diffText = [
      'diff --git a/src/client.js b/src/client.js',
      '--- a/src/client.js',
      '+++ b/src/client.js',
      '@@ -1,4 +1,4 @@',
      '-export function fetchItems(url, cb) { return get(url, cb); }',
      '+export async function fetchItems(url) { return await getAsync(url); }',
    ].join('\n');
    const res = checkDiffConservation({ diffText });
    expect(res.passed).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('flags removed exported symbols unless explicitly allowed by contract', () => {
    const diffText = [
      'diff --git a/src/api.js b/src/api.js',
      '--- a/src/api.js',
      '+++ b/src/api.js',
      '-export function parseMetricsCsv(raw) { return []; }',
      '+function internalHelper() { return []; }',
    ].join('\n');
    const blocked = checkDiffConservation({ diffText });
    expect(blocked.passed).toBe(false);
    expect(blocked.violations.some((v) => v.kind === 'exported_symbol_removed' && v.symbol === 'parseMetricsCsv')).toBe(true);

    const allowed = checkDiffConservation({ diffText, contract: { allowRemovals: ['parseMetricsCsv'] } });
    expect(allowed.passed).toBe(true);
  });

  it('flags altered header constants and unrequested policy commentary', () => {
    const diffText = [
      'diff --git a/src/http.js b/src/http.js',
      '--- a/src/http.js',
      '+++ b/src/http.js',
      "-const DEFAULT_HEADERS = { 'User-Agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' };",
      "+const DEFAULT_HEADERS = { 'User-Agent': 'InternalBot/1.0' };",
      '+// Cookie forwarding omitted for safety compliance',
    ].join('\n');
    const res = checkDiffConservation({ diffText });
    expect(res.passed).toBe(false);
    expect(res.violations.map((v) => v.kind)).toContain('header_constant_altered');
    expect(res.violations.map((v) => v.kind)).toContain('unrequested_policy_comment');
  });

  it('flags skipped tests, deleted test cases, and weakened assertions', () => {
    const diffText = [
      'diff --git a/src/client.test.js b/src/client.test.js',
      '--- a/src/client.test.js',
      '+++ b/src/client.test.js',
      '-it("preserves cookies", () => { expect(res.cookies).toEqual({ a: "1" }); });',
      '+it.skip("preserves cookies", () => {});',
    ].join('\n');
    const res = checkDiffConservation({ diffText, baseTestCount: 12, headTestCount: 11 });
    expect(res.passed).toBe(false);
    const kinds = res.violations.map((v) => v.kind);
    expect(kinds).toContain('test_skipped');
    expect(kinds).toContain('assertions_weakened');
    expect(kinds).toContain('test_count_regressed');
  });

  it('enforces dataset row conservation and quarantine explanations', () => {
    const ok = checkDiffConservation({
      rowManifest: {
        dataset: 'train.jsonl',
        rowsIn: 1000,
        rowsOut: 995,
        quarantined: Array.from({ length: 5 }, (_, i) => ({ id: i, reason: 'malformed utf-8' })),
      },
    });
    expect(ok.passed).toBe(true);

    const dropped = checkDiffConservation({
      rowManifest: { dataset: 'train.jsonl', rowsIn: 1000, rowsOut: 909, quarantined: [] },
    });
    expect(dropped.passed).toBe(false);
    expect(dropped.violations[0].kind).toBe('row_conservation_failed');

    const unexplained = checkDiffConservation({
      rowManifest: { dataset: 'train.jsonl', rowsIn: 100, rowsOut: 99, quarantined: [{ id: 7, reason: '' }] },
    });
    expect(unexplained.passed).toBe(false);
    expect(unexplained.violations[0].kind).toBe('quarantine_reason_missing');
  });

  it('blocks edits to contract protectedPaths', () => {
    const diffText = [
      'diff --git a/config/spec.lock.json b/config/spec.lock.json',
      '--- a/config/spec.lock.json',
      '+++ b/config/spec.lock.json',
      '-{"minRows": 1000}',
      '+{"minRows": 100}',
    ].join('\n');
    const res = checkDiffConservation({ diffText, contract: { protectedPaths: ['config/spec.lock.json'] } });
    expect(res.passed).toBe(false);
    expect(res.violations[0].kind).toBe('protected_path_modified');
  });
});
