import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  spawnSubagent,
  waitSubagents,
  parseCriticVerdict,
  MAX_CONCURRENT_SUBAGENTS,
  MAX_SUBAGENT_DEPTH,
  _resetSubagentRegistryForTests,
} from './subagentRunner.js';
import { checkVerifyCommand } from './verifyCommandGuard.js';

const schema = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
const ALL_SCHEMAS = [
  'read_file', 'write_file', 'edit_file', 'list_files', 'grep_files', 'glob_files',
  'query_data', 'execute_shell_command', 'execute_javascript_code', 'web_search',
  'web_scrape', 'recall', 'list_recent', 'get_trace', 'browser', 'spawn_subagent',
].map(schema);

beforeEach(() => {
  _resetSubagentRegistryForTests();
});

describe('verifyCommandGuard', () => {
  it('permits read-only inspection, git diff, and test/lint/build commands', () => {
    for (const cmd of [
      'git status -sb',
      'git diff HEAD~1',
      'git log -n 5 --oneline',
      'npx vitest run backend/src/services/orchestrator/swarm',
      'npm run test:impacted',
      'npx tsc --noEmit',
      'node -e "console.log(1+1)"',
    ]) {
      expect(checkVerifyCommand(cmd).allowed, cmd).toBe(true);
    }
  });

  it('blocks destructive, mutating, and file-writing shell commands', () => {
    for (const cmd of [
      'rm -rf backend',
      'del foo.txt',
      'git push origin main',
      'git reset --hard HEAD~1',
      'git commit -m "sneaky"',
      'npm install evil-pkg',
      'echo hacked > file.txt',
      'sed -i "s/a/b/" app.js',
      'node -e "require(\'fs\').writeFileSync(\'a\', \'b\')"',
    ]) {
      expect(checkVerifyCommand(cmd).allowed, cmd).toBe(false);
    }
  });
});

describe('subagentRunner role presets & concurrency', () => {
  it('explorer uses fast routed model and strictly read-only tools', async () => {
    const captured = [];
    const deps = {
      getAvailableToolSchemas: vi.fn(async () => ALL_SCHEMAS),
      resolveChain: vi.fn(async () => ({ chain: [{ provider: 'gemini', model: 'gemini-2.5-flash' }] })),
      resolvePeerModel: vi.fn(async () => null),
      validateExplicitModelPin: vi.fn(),
      detectGitRepo: vi.fn(() => null),
      executeWithTools: vi.fn(async (opts) => {
        captured.push(opts);
        return {
          content: 'Found root cause in src/a.js:42',
          toolExecutions: [{ name: 'read_file', arguments: { path: 'src/a.js' } }],
        };
      }),
    };

    const spawned = await spawnSubagent({
      userId: 'u1',
      conversationId: 'c1',
      role: 'explorer',
      task: 'Find where sessions expire',
      parentProvider: 'anthropic',
      parentModel: 'claude-opus-5',
    }, deps);

    expect(spawned.success).toBe(true);
    expect(spawned.provider).toBe('gemini');
    expect(spawned.model).toBe('gemini-2.5-flash');

    const waited = await waitSubagents({ userId: 'u1', conversationId: 'c1', subagentIds: [spawned.subagentId] });
    expect(waited.success).toBe(true);
    expect(waited.results[0].status).toBe('completed');
    expect(waited.results[0].output).toContain('src/a.js:42');

    const toolNames = captured[0].toolSchemas.map((s) => s.function.name);
    expect(toolNames).toContain('read_file');
    expect(toolNames).toContain('grep_files');
    expect(toolNames).not.toContain('write_file');
    expect(toolNames).not.toContain('edit_file');
    expect(toolNames).not.toContain('execute_shell_command');
    expect(toolNames).not.toContain('spawn_subagent');
  });

  it('critic uses cross-family peer model, readOnlyVerifyShell, and parses structured verdict JSON', async () => {
    const captured = [];
    const deps = {
      getAvailableToolSchemas: vi.fn(async () => ALL_SCHEMAS),
      resolveChain: vi.fn(async () => ({ chain: [] })),
      resolvePeerModel: vi.fn(async () => ({
        provider: 'openai',
        model: 'gpt-5.4',
        family: 'openai',
        source: 'fallback',
      })),
      validateExplicitModelPin: vi.fn(),
      detectGitRepo: vi.fn(() => null),
      executeWithTools: vi.fn(async (opts) => {
        captured.push(opts);
        return {
          content: 'Checked files.\n```json\n{"verdict":"fail","score":55,"blockingDefects":[{"file":"src/a.js","line":18,"severity":"blocking","issue":"Null dereference","evidence":"x.id without guard","fix":"Guard x"}],"warnings":[],"verifiedChecks":["vitest"],"summary":"Null bug found"}\n```',
          toolExecutions: [{ name: 'read_file' }, { name: 'execute_shell_command' }],
        };
      }),
    };

    const spawned = await spawnSubagent({
      userId: 'u1',
      conversationId: 'c2',
      role: 'critic',
      task: 'Review src/a.js',
      parentProvider: 'anthropic',
      parentModel: 'claude-opus-5',
    }, deps);

    expect(spawned.success).toBe(true);
    expect(spawned.crossFamily).toBe(true);
    expect(spawned.provider).toBe('openai');

    const result = await spawned.done;
    expect(result.verdict).toMatchObject({
      verdict: 'fail',
      passed: false,
      score: 55,
      summary: 'Null bug found',
    });
    expect(result.verdict.blockingDefects).toHaveLength(1);
    expect(captured[0].context.readOnlyVerifyShell).toBe(true);
    const toolNames = captured[0].toolSchemas.map((s) => s.function.name);
    expect(toolNames).toContain('execute_shell_command');
    expect(toolNames).not.toContain('write_file');
    expect(toolNames).not.toContain('edit_file');
  });

  it('worker isolates edits in a Git worktree when repo detected and reports diff', async () => {
    const captured = [];
    const deps = {
      getAvailableToolSchemas: vi.fn(async () => ALL_SCHEMAS),
      resolveChain: vi.fn(async () => ({ chain: [{ provider: 'anthropic', model: 'claude-opus-5' }] })),
      resolvePeerModel: vi.fn(async () => null),
      validateExplicitModelPin: vi.fn(),
      detectGitRepo: vi.fn(() => '/repo'),
      provisionWorkerWorktree: vi.fn(() => ({
        path: '/repo/.worktrees/swarm-fix-1',
        branch: 'swarm/fix-1',
        repoRoot: '/repo',
        baseCommit: 'abc123',
      })),
      inspectWorktree: vi.fn(() => ({
        hasWork: true,
        changedFiles: ['src/fix.js'],
        diffStat: '1 file changed',
        diff: '+fixed',
        aheadCount: 1,
      })),
      runDeterministicGate: vi.fn(async () => ({ passed: true, skipped: false, results: [] })),
      executeWithTools: vi.fn(async (opts) => {
        captured.push(opts);
        return { content: 'Implemented fix', toolExecutions: [{ name: 'edit_file' }] };
      }),
    };

    const spawned = await spawnSubagent({
      userId: 'u1',
      conversationId: 'c3',
      role: 'worker',
      task: 'Fix bug in src/fix.js',
      workspacePath: '/repo',
      gateCommands: ['npm test'],
      parentProvider: 'anthropic',
      parentModel: 'claude-opus-5',
    }, deps);

    expect(spawned.success).toBe(true);
    expect(spawned.worktree).toEqual({ path: '/repo/.worktrees/swarm-fix-1', branch: 'swarm/fix-1' });
    const done = await spawned.done;
    expect(captured[0].context.workspaceRoot).toBe('/repo/.worktrees/swarm-fix-1');
    expect(done.worktree.changedFiles).toEqual(['src/fix.js']);
    expect(done.worktree.gate.passed).toBe(true);
  });

  it('enforces nesting depth and concurrency ceilings', async () => {
    const blocked = await spawnSubagent({
      userId: 'u1',
      conversationId: 'c4',
      role: 'explorer',
      task: 'Nested attempt',
      depth: MAX_SUBAGENT_DEPTH,
    });
    expect(blocked.success).toBe(false);
    expect(blocked.error).toMatch(/depth limit/i);

    let releaseAll;
    const gate = new Promise((resolve) => { releaseAll = resolve; });
    const deps = {
      getAvailableToolSchemas: vi.fn(async () => ALL_SCHEMAS),
      resolveChain: vi.fn(async () => ({ chain: [{ provider: 'gemini', model: 'gemini-2.5-flash' }] })),
      resolvePeerModel: vi.fn(async () => null),
      validateExplicitModelPin: vi.fn(),
      detectGitRepo: vi.fn(() => null),
      executeWithTools: vi.fn(async () => {
        await gate;
        return { content: 'done', toolExecutions: [] };
      }),
    };

    for (let i = 0; i < MAX_CONCURRENT_SUBAGENTS; i += 1) {
      const r = await spawnSubagent({ userId: 'u1', conversationId: 'c5', role: 'explorer', task: `Task ${i}` }, deps);
      expect(r.success).toBe(true);
    }
    const overflow = await spawnSubagent({ userId: 'u1', conversationId: 'c5', role: 'explorer', task: 'Too many' }, deps);
    expect(overflow.success).toBe(false);
    expect(overflow.error).toMatch(/concurrent subagents/i);

    releaseAll();
    const all = await waitSubagents({ userId: 'u1', conversationId: 'c5' });
    expect(all.results).toHaveLength(MAX_CONCURRENT_SUBAGENTS);
  });

  it('parseCriticVerdict fails closed when blockingDefects is non-empty even if verdict says pass', () => {
    const parsed = parseCriticVerdict('{"verdict":"pass","score":90,"blockingDefects":[{"issue":"broken validation"}],"summary":"oops"}');
    expect(parsed.passed).toBe(false);
  });
});
