/**
 * dualModeTurn.js — blind parallel cross-family analysis + synthesis pre-pass.
 *
 * When the user enables Dual Mode on an orchestrator turn:
 *   1. Resolves a configured peer model from a DIFFERENT model family.
 *   2. Dispatches the raw user prompt to BOTH the primary model and peer model
 *      in parallel inside isolated, read-only, non-persisted sub-turns (neither
 *      sees the other's draft; both share user instructions and memory).
 *   3. Injects a synthesis packet into this turn's user message so the main
 *      turn streams a unified synthesis with live tool verification for any
 *      factual disagreement, blindspots caught, and collapsible raw outputs.
 *   4. Restores the clean raw user prompt before persistence so saved history
 *      never bloats with ephemeral synthesis scaffolding.
 *
 * Guardrails:
 *   - Hard recursion lock: blind branches set dualMode=false and _dualBranch=true.
 *   - Narrowing only: branch tools are the intersection of DUAL_READ_ONLY_TOOLS
 *     and any explicit user enabledTools selection.
 *   - No silent same-family rollover: branches pin model.fallback='none'.
 *   - Cancellation propagates immediately via turn.streamAbortController.signal.
 */

import { randomUUID } from 'node:crypto';
import { createHeadlessTransport } from './headlessTransport.js';
import { resolvePeerModel, formatModelLabel } from './peerModelResolver.js';
import { PERSIST_NONE } from './runtimeOptions.js';

export const DUAL_BRANCH_MAX_ROUNDS = 8;
const MAX_BRANCH_HISTORY_MESSAGES = 12;
const MAX_HISTORY_MSG_CHARS = 4000;
const MAX_OUTPUT_CHARS_IN_PACKET = 12000;

export const DUAL_READ_ONLY_TOOLS = Object.freeze(new Set([
  'read_file',
  'list_files',
  'grep_files',
  'glob_files',
  'web_search',
  'web_scrape',
  'recall',
  'list_recent',
  'get_trace',
  'get_agent_memories',
  'query_data',
  'get_agnt_api',
  'my_email_inbox',
  'agnt_site_analytics',
  'ga4_api',
  'searchconsole_api',
  'view_image',
  'analyze_image',
]));

export const DUAL_BRANCH_RUNTIME = Object.freeze({
  profile: 'ui',
  persist: PERSIST_NONE,
  broadcast: false,
  limits: { maxToolRounds: DUAL_BRANCH_MAX_ROUNDS },
  model: { fallback: 'none' },
});

/** Narrow the branch toolset to read-only tools without widening user restrictions. */
export function selectReadOnlyTools(enabledTools) {
  if (enabledTools instanceof Set) {
    return [...enabledTools].filter((name) => DUAL_READ_ONLY_TOOLS.has(name));
  }
  if (Array.isArray(enabledTools)) {
    return enabledTools.filter((name) => DUAL_READ_ONLY_TOOLS.has(name));
  }
  return [...DUAL_READ_ONLY_TOOLS];
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function clipText(text, max) {
  const str = String(text || '');
  return str.length > max ? `${str.slice(0, max)}\n\n[…truncated]` : str;
}

/** Extract clean prior user/assistant turns for isolated blind context. */
export function buildBlindBranchHistory(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const clean = [];
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    const text = extractMessageText(msg.content).trim();
    if (!text) continue;
    clean.push({ role: msg.role, content: clipText(text, MAX_HISTORY_MSG_CHARS) });
  }
  return clean.slice(-MAX_BRANCH_HISTORY_MESSAGES);
}

/** Build the independent blind prompt sent to each branch (never contains the other model's draft). */
export function buildBlindBranchPrompt(rawPrompt) {
  return [
    '[DUAL MODE — INDEPENDENT BLIND ANALYSIS]',
    'Answer the user request below completely independently. You have read-only tools to inspect files, data, memory, or the web — prefer direct verification over guessing. Be concrete, cite exact evidence, and surface key risks, edge cases, or assumptions.',
    '',
    'User request:',
    rawPrompt,
  ].join('\n');
}

function formatBranchSection(slotName, branch) {
  const header = `### ${slotName}: ${branch.label} (${branch.provider}/${branch.model})`;
  if (!branch.ok) {
    return `${header}\n[Branch failed: ${branch.error || 'no response'}]`;
  }
  return `${header}\n${clipText(branch.content || '(empty response)', MAX_OUTPUT_CHARS_IN_PACKET)}`;
}

/** Build the synthesis prompt injected into the active turn's user message. */
export function buildDualSynthesisPacket({ rawPrompt, primary, peer }) {
  return [
    '[DUAL MODE — BLIND CROSS-FAMILY SYNTHESIS]',
    `Two independent models from different families (${primary.label} and ${peer.label}) answered the user's request blind in parallel without seeing each other's outputs.`,
    '',
    'Your job as synthesizer:',
    '1. EVIDENCE BEATS ELOQUENCE: Whenever the two models disagree on a verifiable factual claim (file contents, metrics, behavior, dates, or code), run a tool RIGHT NOW to verify the truth before answering. Never average two opinions.',
    '2. Present a **Merged Answer / Recommendation** combining the strongest verified conclusions from both.',
    `3. Include a concise **Blindspots Caught** section highlighting what only ${primary.label} caught, what only ${peer.label} caught, and any factual disagreements you verified.`,
    `4. End with collapsible raw outputs for both models using HTML details tags: <details><summary>Raw output — ${primary.label}</summary>...</details> and <details><summary>Raw output — ${peer.label}</summary>...</details>.`,
    '',
    '--- ORIGINAL USER REQUEST ---',
    rawPrompt,
    '',
    '--- INDEPENDENT BLIND OUTPUTS ---',
    formatBranchSection('Model A', primary),
    '',
    formatBranchSection('Model B', peer),
  ].join('\n');
}

function emitBranchStart(turn, callId, toolName, spec) {
  turn.sendEvent?.('tool_start', {
    assistantMessageId: turn.assistantMessageId || null,
    toolCall: {
      id: callId,
      name: toolName,
      args: { provider: spec.provider, model: spec.model, mode: 'blind_read_only' },
    },
  });
}

function emitBranchEnd(turn, callId, toolName, spec, outcome, durationMs) {
  turn.sendEvent?.('tool_end', {
    assistantMessageId: turn.assistantMessageId || null,
    toolCall: {
      id: callId,
      name: toolName,
      result: outcome.ok
        ? { status: 'completed', provider: spec.provider, model: spec.model, chars: (outcome.content || '').length, durationMs }
        : { status: 'failed', provider: spec.provider, model: spec.model, error: outcome.error, durationMs },
      error: outcome.ok ? undefined : outcome.error,
    },
  });
}

async function runSingleBlindBranch({ turn, spec, toolName, blindPrompt, priorHistory, readOnlyTools, executeSegment }) {
  const callId = `dual-${randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();
  emitBranchStart(turn, callId, toolName, spec);
  const transport = createHeadlessTransport();

  let outcome;
  try {
    await executeSegment(
      {
        userId: turn.userId,
        authToken: turn.authToken,
        files: [],
        chatType: 'orchestrator',
        originClientId: null,
        transport,
        signal: turn.streamAbortController?.signal,
        internalRuntime: DUAL_BRANCH_RUNTIME,
        body: {
          message: blindPrompt,
          history: priorHistory,
          conversationId: `dual-${randomUUID()}`,
          provider: spec.provider,
          model: spec.model,
          routingMode: 'pinned',
          persistDefault: false,
          enabledTools: readOnlyTools,
          dualMode: false,
          _dualBranch: true,
        },
      },
      {},
    );
    outcome = transport.outcome();
  } catch (error) {
    outcome = { ok: false, content: null, error: error?.message || String(error), imageIds: [] };
  }

  emitBranchEnd(turn, callId, toolName, spec, outcome, Date.now() - startedAt);
  return {
    provider: spec.provider,
    model: spec.model,
    label: formatModelLabel(spec.provider, spec.model),
    ok: outcome.ok,
    content: outcome.content,
    error: outcome.error,
  };
}

/**
 * Run the blind parallel pre-pass for a Dual Mode turn and rewrite the turn's
 * latest user message to the synthesis packet for the upcoming streaming pass.
 */
export async function runDualModePrepass(turn, { executeSegment, resolvePeer = resolvePeerModel } = {}) {
  if (!turn?.dualMode || turn.streamAbortController?.signal?.aborted) {
    return { active: false, reason: 'disabled' };
  }
  if (typeof executeSegment !== 'function') {
    return { active: false, reason: 'missing_executor' };
  }

  const lastUserIdx = Array.isArray(turn.messages)
    ? turn.messages.findLastIndex((m) => m?.role === 'user')
    : -1;
  if (lastUserIdx === -1) return { active: false, reason: 'no_user_message' };

  const latestUserMsg = turn.messages[lastUserIdx];
  const rawPrompt = extractMessageText(latestUserMsg.content).trim();
  if (!rawPrompt) return { active: false, reason: 'empty_prompt' };

  const peer = await resolvePeer({
    userId: turn.userId,
    currentProvider: turn.normalizedProvider,
    currentModel: turn.model,
  });

  if (!peer) {
    const noticeId = `dual-skip-${randomUUID().slice(0, 8)}`;
    turn.sendEvent?.('tool_start', {
      assistantMessageId: turn.assistantMessageId || null,
      toolCall: { id: noticeId, name: 'dual_mode_check', args: { status: 'single_model_fallback' } },
    });
    turn.sendEvent?.('tool_end', {
      assistantMessageId: turn.assistantMessageId || null,
      toolCall: {
        id: noticeId,
        name: 'dual_mode_check',
        result: { status: 'skipped', reason: 'No cross-family peer configured; running single model.' },
      },
    });
    return { active: false, reason: 'no_peer' };
  }

  const primarySpec = { provider: turn.normalizedProvider, model: turn.model };
  const peerSpec = { provider: peer.provider, model: peer.model };
  const priorHistory = buildBlindBranchHistory(turn.messages.slice(0, lastUserIdx));
  const readOnlyTools = selectReadOnlyTools(turn.conversationContext?.enabledTools);
  const blindPrompt = buildBlindBranchPrompt(rawPrompt);

  const [primaryResult, peerResult] = await Promise.all([
    runSingleBlindBranch({
      turn,
      spec: primarySpec,
      toolName: `dual_blind:${formatModelLabel(primarySpec.provider, primarySpec.model)}`,
      blindPrompt,
      priorHistory,
      readOnlyTools,
      executeSegment,
    }),
    runSingleBlindBranch({
      turn,
      spec: peerSpec,
      toolName: `dual_blind:${formatModelLabel(peerSpec.provider, peerSpec.model)}`,
      blindPrompt,
      priorHistory,
      readOnlyTools,
      executeSegment,
    }),
  ]);

  if (turn.streamAbortController?.signal?.aborted) {
    return { active: false, reason: 'aborted' };
  }

  const packet = buildDualSynthesisPacket({
    rawPrompt,
    primary: primaryResult,
    peer: peerResult,
  });

  turn._dualOriginalUserMessage = {
    index: lastUserIdx,
    content: latestUserMsg.content,
  };
  if (Array.isArray(latestUserMsg.content)) {
    const nonTextParts = latestUserMsg.content.filter((part) => typeof part !== 'string' && part?.type !== 'text');
    latestUserMsg.content = [{ type: 'text', text: packet }, ...nonTextParts];
  } else {
    latestUserMsg.content = packet;
  }

  return { active: true, primary: primaryResult, peer: peerResult };
}

/**
 * Restore the original clean user prompt before persisting conversation logs
 * and saved transcripts so Dual Mode synthesis packets do not bloat history.
 */
export function restoreDualUserMessage(turn) {
  const saved = turn?._dualOriginalUserMessage;
  if (!saved || !Array.isArray(turn?.messages)) return false;
  const target = turn.messages[saved.index];
  if (!target || target.role !== 'user') return false;
  target.content = saved.content;
  turn._dualOriginalUserMessage = null;
  return true;
}
