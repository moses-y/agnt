import { describe, it, expect, vi } from 'vitest';
import { buildSprintContract, formatSprintContractPrompt } from './sprintContract.js';
import { runToolEquippedVerification } from './toolEquippedVerifier.js';
import { reviewWorkSemantics } from '../semanticWorkReview.js';

const schema = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });

describe('sprintContract', () => {
  it('compiles explicit deliverables, done-when checks, and verification commands', () => {
    const contract = buildSprintContract({
      goal: {
        success_criteria: {
          sprintContract: {
            deliverables: ['backend/src/feature.js'],
            verificationCommands: ['npx vitest run backend/src/feature.test.js'],
          },
        },
        world_state: { swarmConfig: { gateCommands: ['npm run lint'] } },
      },
      task: {
        id: 't1',
        description: 'Implement feature. Done when: feature exports runFeature and passes tests.',
      },
    });

    expect(contract.deliverables).toContain('backend/src/feature.js');
    expect(contract.acceptanceChecks).toContain('feature exports runFeature and passes tests.');
    expect(contract.verificationCommands).toEqual(['npx vitest run backend/src/feature.test.js', 'npm run lint']);

    const formatted = formatSprintContractPrompt(contract);
    expect(formatted).toContain('SPRINT / ACCEPTANCE CONTRACT');
    expect(formatted).toContain('backend/src/feature.js');
    expect(formatted).toContain('npx vitest run backend/src/feature.test.js');
  });
});

describe('toolEquippedVerifier', () => {
  it('runs deterministic sprint checks, equips read-only tools on cross-family model, and returns verificationEvidence', async () => {
    const captured = [];
    const deps = {
      resolvePeerModel: vi.fn(async () => ({ provider: 'openai', model: 'gpt-5.4', family: 'openai', source: 'fallback' })),
      resolveChain: vi.fn(async () => ({ chain: [] })),
      getAvailableToolSchemas: vi.fn(async () => [
        'read_file', 'write_file', 'edit_file', 'grep_files', 'glob_files', 'list_files', 'execute_shell_command', 'browser',
      ].map(schema)),
      runDeterministicGate: vi.fn(async () => ({
        passed: true,
        skipped: false,
        results: [{ command: 'npx vitest run', ok: true, code: 0, stdout: '5 passed', stderr: '', durationMs: 120 }],
      })),
      executeWithTools: vi.fn(async (opts) => {
        captured.push(opts);
        return {
          content: '{"score":94,"criteriaMet":{"feature":true},"feedback":"Verified directly in files and tests."}',
          toolExecutions: [
            { name: 'read_file', arguments: { path: 'backend/src/feature.js' } },
            { name: 'execute_shell_command', arguments: { command: 'git diff --stat' } },
          ],
          usage: { input_tokens: 400, output_tokens: 120 },
        };
      }),
    };

    const usageCalls = [];
    const res = await runToolEquippedVerification({
      prompt: 'Evaluate task t1',
      systemPrompt: 'Return valid JSON only.',
      userId: 'u1',
      builderProvider: 'anthropic',
      builderModel: 'claude-opus-5',
      goalId: 'g1',
      workspaceRoot: '/repo',
      sprintContract: {
        deliverables: ['backend/src/feature.js'],
        acceptanceChecks: ['Exports runFeature'],
        verificationCommands: ['npx vitest run'],
      },
      includeBrowser: true,
      accumulateUsage: (u, s) => usageCalls.push({ u, s }),
    }, deps);

    expect(res.text).toContain('"score":94');
    expect(res.verificationEvidence).toMatchObject({
      mode: 'tool_equipped',
      provider: 'openai',
      model: 'gpt-5.4',
      crossFamily: true,
      toolCallCount: 2,
      inspectedFiles: ['backend/src/feature.js'],
    });
    expect(res.verificationEvidence.deterministicChecks.passed).toBe(true);
    expect(usageCalls).toHaveLength(1);

    const toolNames = captured[0].toolSchemas.map((s) => s.function.name);
    expect(toolNames).toContain('read_file');
    expect(toolNames).toContain('execute_shell_command');
    expect(toolNames).toContain('browser');
    expect(toolNames).not.toContain('write_file');
    expect(toolNames).not.toContain('edit_file');
    expect(captured[0].context.readOnlyVerifyShell).toBe(true);
    expect(captured[0].context.workspaceRoot).toBe('/repo');
    expect(captured[0].messages[0].content).toContain('DETERMINISTIC VERIFICATION COMMANDS');
  });

  it('semanticWorkReview uses tool-equipped verifier when enableTools is true', async () => {
    const mockVerify = vi.fn(async () => ({
      text: JSON.stringify({ complete: false, unmet: ['Test suite fails'], reason: 'Verified via vitest' }),
      verificationEvidence: {
        mode: 'tool_equipped',
        provider: 'openai',
        model: 'gpt-5.4',
        crossFamily: true,
        toolCallCount: 2,
        toolsUsed: ['read_file', 'execute_shell_command'],
      },
    }));

    const verdict = await reviewWorkSemantics(
      {
        work: { id: 'w1', owner_id: 'u1', objective: 'Fix login test' },
        history: {
          finalContent: 'All fixed!',
          messages: [{ role: 'user', content: 'Fix login test' }],
          runtimeSelection: { provider: 'anthropic', model: 'claude-opus-5' },
        },
        authority: { authToken: 'tok' },
        enableTools: true,
        workspaceRoot: '/repo',
      },
      { runToolEquippedVerification: mockVerify },
    );

    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(verdict.complete).toBe(false);
    expect(verdict.kind).toBe('tool_verified_judgment');
    expect(verdict.crossFamily).toBe(true);
    expect(verdict.verificationEvidence.toolCallCount).toBe(2);
  });
});
