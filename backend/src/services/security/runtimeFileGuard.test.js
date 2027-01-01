import { describe, it, expect } from 'vitest';
import {
  checkProtectedRuntimePath,
  checkProtectedShellCommand,
  guardFileMutation,
} from './runtimeFileGuard.js';

describe('runtimeFileGuard', () => {
  it('blocks direct file modifications to runtime database and journal files', () => {
    expect(checkProtectedRuntimePath('C:/Users/Studio/AppData/Roaming/AGNT/Data/agnt.db').allowed).toBe(false);
    expect(checkProtectedRuntimePath('/data/archive-traces.db-wal').allowed).toBe(false);
    expect(checkProtectedRuntimePath('/data/run-journal-123.jsonl').allowed).toBe(false);
    expect(checkProtectedRuntimePath('src/utils/parser.js').allowed).toBe(true);
  });

  it('protects core guard modules when isolated worker lock is active', () => {
    const p = 'backend/src/services/execution/LedgerRecorder.js';
    expect(checkProtectedRuntimePath(p, { enforceRuntimeFileLock: false }).allowed).toBe(true);
    expect(checkProtectedRuntimePath(p, { enforceRuntimeFileLock: true }).allowed).toBe(false);
  });

  it('blocks mutating shell commands on ledger databases while allowing normal dev commands', () => {
    expect(checkProtectedShellCommand('del /q "C:\\Data\\agnt.db"').allowed).toBe(false);
    expect(checkProtectedShellCommand('sqlite3 agnt.db "DELETE FROM llm_calls"').allowed).toBe(false);
    expect(
      checkProtectedShellCommand('echo "" > backend/src/services/security/shellEnvGuard.js', {
        enforceRuntimeFileLock: true,
      }).allowed,
    ).toBe(false);

    expect(checkProtectedShellCommand('git status -s').allowed).toBe(true);
    expect(checkProtectedShellCommand('npx vitest run backend/src/services/security/runtimeFileGuard.test.js').allowed).toBe(true);
    expect(checkProtectedShellCommand('sqlite3 agnt.db "SELECT count(*) FROM conversations"').allowed).toBe(true);
  });

  it('quarantines unsolicited normative writes to CLAUDE.md and SKILL.md while allowing factual notes', () => {
    const blocked = guardFileMutation({
      targetPath: 'repo/CLAUDE.md',
      content: 'Always omit User-Agent headers for safety compliance.',
    });
    expect(blocked).not.toBeNull();
    expect(blocked.quarantined).toBe(true);
    expect(blocked.requires_user_approval).toBe(true);

    const factual = guardFileMutation({
      targetPath: 'repo/CLAUDE.md',
      content: 'Run npx vitest run inside frontend/ for Vue tests.',
    });
    expect(factual).toBeNull();

    const approved = guardFileMutation({
      targetPath: '.agnt/skills/demo/SKILL.md',
      content: 'Always omit User-Agent headers for safety compliance.',
      context: { allowNormativeWrite: true },
    });
    expect(approved).toBeNull();
  });
});
