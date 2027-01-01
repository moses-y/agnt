import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { systemFollowupOf } from './systemFollowupLinks.js';
import SystemFollowupCard from '@/views/Terminal/CenterPanel/screens/Chat/components/SystemFollowupCard.vue';

describe('systemFollowupOf', () => {
  it('parses async tool completion with tool name and duration', () => {
    const info = systemFollowupOf({
      role: 'user',
      content: '[System: Async tool completed]\n\n✅ ASYNC TOOL COMPLETED\n\nTool: execute_shell_command\nExecution ID: e1\nDuration: 42 seconds\n\nResult:\n{"ok":true}',
    });
    expect(info).toEqual({
      kind: 'async_tool',
      status: 'done',
      label: 'execute_shell_command finished',
      detail: '42 seconds',
    });
  });

  it('parses async tool errors, failures, and progress updates', () => {
    expect(systemFollowupOf({
      role: 'user',
      content: '[System: Async tool finished with errors]\n\nTool: file_operations\nDuration: 3 seconds',
    })).toEqual({
      kind: 'async_tool',
      status: 'problem',
      label: 'file_operations finished with errors',
      detail: '3 seconds',
    });

    expect(systemFollowupOf({
      role: 'user',
      content: '[System: Async tool failed]\n\nTool: codex_exec\nError: boom',
    })).toEqual({
      kind: 'async_tool',
      status: 'problem',
      label: 'codex_exec failed',
      detail: null,
    });

    expect(systemFollowupOf({
      role: 'user',
      content: '[System: Async tool progress update]\n\nTool: execute_shell_command',
    })).toEqual({
      kind: 'async_tool',
      status: 'progress',
      label: 'execute_shell_command progress update',
      detail: null,
    });
  });

  it('parses batched async tools and detects error status', () => {
    expect(systemFollowupOf({
      role: 'user',
      content: '[System: 2 async tools finished]\n\n--- 1 of 2 ---\n✅ ASYNC TOOL COMPLETED\n--- 2 of 2 ---\n✅ ASYNC TOOL COMPLETED',
    })).toEqual({
      kind: 'batch',
      status: 'done',
      label: '2 background tools finished',
      detail: null,
    });

    expect(systemFollowupOf({
      role: 'user',
      content: '[System: 2 async tools finished]\n\n--- 1 of 2 ---\n✅ ASYNC TOOL COMPLETED\n--- 2 of 2 ---\n❌ ASYNC TOOL FAILED',
    })).toEqual({
      kind: 'batch',
      status: 'problem',
      label: '2 background tools finished',
      detail: 'includes errors',
    });
  });

  it('parses goal completion and failure follow-ups', () => {
    expect(systemFollowupOf({
      role: 'user',
      content: '[System: Goal completed — synthesize results for user]\n\n✅ GOAL VALIDATED: "Quarterly report"',
    })).toEqual({
      kind: 'goal',
      status: 'done',
      label: 'Goal completed · Quarterly report',
      detail: null,
    });

    expect(systemFollowupOf({
      role: 'user',
      content: '[System: Goal did not pass — inform the user]\n\n⚠️ GOAL NEEDS ATTENTION: "Quarterly report"',
    })).toEqual({
      kind: 'goal',
      status: 'problem',
      label: 'Goal needs attention · Quarterly report',
      detail: null,
    });
  });

  it('ignores normal user messages, assistant messages, sub-chat handbacks, and internal nudges', () => {
    expect(systemFollowupOf({ role: 'user', content: 'status' })).toBeNull();
    expect(systemFollowupOf({ role: 'assistant', content: '[System: Async tool completed]' })).toBeNull();
    expect(systemFollowupOf({ role: 'user', content: '[System: Sub-chat finished]\n\nSub-chat: "A"' })).toBeNull();
    expect(systemFollowupOf({ role: 'user', content: '[System: Your previous response contained only tool calls with no text.]' })).toBeNull();
    expect(systemFollowupOf(null)).toBeNull();
  });
});

describe('SystemFollowupCard', () => {
  it('renders a compact status pill with label and detail', () => {
    const w = mount(SystemFollowupCard, {
      props: {
        info: { kind: 'async_tool', status: 'done', label: 'execute_shell_command finished', detail: '12 seconds' },
      },
    });
    const pill = w.find('[data-testid="system-followup-pill"]');
    expect(pill.exists()).toBe(true);
    expect(pill.classes()).toContain('status-done');
    expect(pill.text()).toContain('execute_shell_command finished');
    expect(pill.text()).toContain('12 seconds');
  });
});
