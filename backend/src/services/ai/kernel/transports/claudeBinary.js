/**
 * The `claude-code` provider, served by the Claude Code app itself.
 *
 * To AGNT's agent loop this is an ordinary adapter: each call returns the
 * model's next step, text and tool calls, and AGNT runs the tools (approvals,
 * ledger, fallback all unchanged). Behind it, one Claude Code process per
 * conversation does the model work; its tool calls wait in the tool server
 * until the loop's next call brings AGNT's results.
 */
import path from 'node:path';
import { BaseAdapter } from './BaseAdapter.js';
import { AnthropicAdapter } from './anthropicMessages.js';
import PathManager from '../../../../utils/PathManager.js';
import { resolveClaudeBinary } from '../../cliRuntime/claudeBinary.js';
import { ClaudeSession, TOOL_PREFIX } from '../../cliRuntime/claudeSession.js';
import { splitSystem, planSync, skeletonOf, buildFreshSession, heldAfterStep, turnContent, exciseFlaggedHistory, messageTextFingerprint } from '../../cliRuntime/historySync.js';
import { withSessionLock, takeSession, returnSession, rememberResumable, getResumable, clearResumable } from '../../cliRuntime/sessionPool.js';
import {
  buildToolset as buildSharedToolset, agntToolCall, contextImages, providerError as sharedProviderError, fingerprintOf,
  computerObservation, observationTarget, USE_TOOL, APP_DEFERRED_STYLE, toolNamesOf, newToolsNote, toolsWithdrawn,
} from '../../cliRuntime/toolset.js';
import { TOOL_LOAD_FIELD } from '../deferredTools.js';

export { USE_TOOL };
const MAX_ALIAS = 64 - TOOL_PREFIX.length;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const STATUS_BY_ERROR = {
  rate_limit: 429, authentication_failed: 401, billing_error: 402, invalid_request: 400,
  server_error: 500, overloaded: 529, max_output_tokens: 400,
};

/** AGNT's tools as the tool server lists them, with names Claude Code accepts. */
export const buildToolset = (tools = []) => buildSharedToolset(tools, { maxNameLength: MAX_ALIAS });
const providerError = (message, status) => sharedProviderError('claude-code', message, status);

function errorFromResult(result, errorKind) {
  const text = String(result?.result || result?.errors?.join?.('; ') || result?.subtype || 'Claude Code reported an error');
  const fromText = /API Error:\s*(\d{3})/.exec(text);
  const status = fromText ? Number(fromText[1]) : (STATUS_BY_ERROR[errorKind] || (result?.subtype === 'error_max_turns' ? 400 : 500));
  return providerError(text, status);
}

function imageBlocks(context) {
  return contextImages(context).map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } }));
}

function normalizeClaudeModel(model) {
  return String(model || '')
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]+\]$/, '')
    .replace(/-\d{8}$/, '');
}

export function claudeModelsMatch(requested, actual) {
  const req = normalizeClaudeModel(requested);
  const act = normalizeClaudeModel(actual);
  if (!req || !act) return true;
  if (req === act) return true;
  // Short family aliases ('opus', 'sonnet', 'haiku') match any model in that family.
  if (!req.includes('-') && act.includes(`-${req}-`)) return true;
  return false;
}

function formatClaudeRefusalText({ category, explanation }) {
  const categoryLabel = category ? ` (${category})` : '';
  const explanationLine = explanation ? ` Provider explanation: ${explanation}` : '';
  return (
    `The model declined to respond to that turn${categoryLabel}. ` +
    `This is a model-side classifier decision, not an API error.${explanationLine}`
  );
}

/** Reads one model step: up to the next tool calls, or to the final answer. */
async function readStep(session, onChunk, signal) {
  let text = '';
  let thinking = '';
  let usage = {};
  let stopReason = null;
  let refusalDetails = null;
  let errorKind = null;
  const requestedModel = session.model || null;
  let reportedModel = null;
  let fallbackReportedTo = null;
  const calls = [];
  const byIndex = new Map();
  const { byAlias } = session.toolset;

  const emitModelFallback = ({ fromModel, toModel, category = null, reason = 'model_refusal_fallback' }) => {
    if (!toModel || fallbackReportedTo === toModel) return;
    fallbackReportedTo = toModel;
    reportedModel = toModel;
    session.degradedTo = toModel;
    const from = fromModel || requestedModel || 'claude';
    console.warn(`[claude-code] Model fallback detected: ${from} -> ${toModel} (${reason})`);
    onChunk?.({
      type: 'model_fallback',
      from: { provider: 'claude-code', model: from },
      to: { provider: 'claude-code', model: toModel },
      reason,
      category,
    });
  };

  const build = () => {
    const content = [];
    if (text) content.push({ type: 'text', text });
    for (const call of calls) content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) });
    return {
      responseMessage: { role: 'assistant', content: content.length ? content : [{ type: 'text', text: ' ' }] },
      toolCalls: calls,
      usage: usage.input_tokens || usage.output_tokens ? usage : undefined,
      ...(stopReason ? { stopReason } : {}),
      ...(reportedModel ? { servedModel: reportedModel } : {}),
    };
  };

  for (;;) {
    const event = await session.next(signal);
    if (event.type === '__exit') {
      const detail = session.stderr.trim().split('\n').slice(-3).join(' ');
      throw providerError(`Claude Code stopped unexpectedly${event.code != null ? ` (exit ${event.code})` : ''}${detail ? `: ${detail}` : ''}`, 503);
    }
    if (event.type === 'system' && event.subtype === 'model_refusal_fallback') {
      const toModel = event.fallbackModel || event.fallback_model || null;
      const fromModel = event.originalModel || event.original_model || requestedModel;
      const category = event.apiRefusalCategory || event.api_refusal_category || null;
      emitModelFallback({
        fromModel,
        toModel,
        category,
        reason: category ? `model_refusal_fallback (${category})` : 'model_refusal_fallback',
      });
      continue;
    }
    if (event.type === 'system' && event.subtype === 'model_refusal_no_fallback') {
      session.refusalTriggered = true;
      continue;
    }
    if (event.type === 'assistant' && event.error) { errorKind = event.error; continue; }
    if (event.type === 'result') {
      if (event.is_error || (event.subtype && event.subtype !== 'success')) throw errorFromResult(event, errorKind);
      if (stopReason === 'refusal') {
        session.refusalTriggered = true;
        const category = refusalDetails?.category || null;
        const explanation = refusalDetails?.explanation || null;
        console.warn(`[claude-code] Refusal stop_reason (model=${reportedModel || requestedModel || 'claude'}, category=${category || 'null'})`);
        calls.length = 0;
        onChunk?.({
          type: 'model_refusal',
          model: reportedModel || requestedModel || 'claude',
          category,
          explanation,
        });
        if (!text.trim()) {
          text = formatClaudeRefusalText({ category, explanation });
          onChunk?.({ type: 'content', delta: text, accumulated: text });
        }
        return build();
      }
      if (!text && !calls.length && typeof event.result === 'string') text = event.result;
      return build();
    }
    if (event.type !== 'stream_event' || event.parent_tool_use_id) continue;

    const raw = event.event || {};
    switch (raw.type) {
      case 'message_start': {
        text = ''; thinking = ''; stopReason = null; refusalDetails = null; byIndex.clear();
        const streamModel = raw.message?.model;
        if (streamModel) {
          reportedModel = streamModel;
          if (requestedModel && !claudeModelsMatch(requestedModel, streamModel)) {
            emitModelFallback({ fromModel: requestedModel, toModel: streamModel, reason: 'model_mismatch' });
          }
        }
        usage = { ...usage, ...(raw.message?.usage || {}) };
        break;
      }
      case 'content_block_start': {
        const block = raw.content_block || {};
        if (block.type === 'tool_use') {
          const entry = { id: block.id, alias: String(block.name || '').replace(TOOL_PREFIX, ''), json: '' };
          byIndex.set(raw.index, entry);
          onChunk?.({ type: 'tool_call_delta', index: calls.length, toolCall: { id: block.id, type: 'function', function: { name: byAlias.get(entry.alias) || entry.alias, arguments: '' } } });
        }
        break;
      }
      case 'content_block_delta': {
        const delta = raw.delta || {};
        if (delta.type === 'text_delta' && delta.text) {
          text += delta.text;
          onChunk?.({ type: 'content', delta: delta.text, accumulated: text });
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          thinking += delta.thinking;
          onChunk?.({ type: 'reasoning', delta: delta.thinking, accumulated: thinking });
        } else if (delta.type === 'input_json_delta') {
          const entry = byIndex.get(raw.index);
          if (entry) entry.json += delta.partial_json || '';
        }
        break;
      }
      case 'content_block_stop': {
        const entry = byIndex.get(raw.index);
        if (entry) {
          let input = {};
          try { input = entry.json ? JSON.parse(entry.json) : {}; } catch { input = {}; }
          const call = agntToolCall(entry.id, entry.alias, input, byAlias);
          calls.push(call);
          session.expectCalls([{ id: entry.id, alias: entry.alias }]);
          onChunk?.({ type: 'tool_call_delta', index: calls.length - 1, toolCall: call });
          onChunk?.({ type: 'tool_call_complete', index: calls.length - 1, toolCall: call });
        }
        break;
      }
      case 'message_delta':
        stopReason = raw.delta?.stop_reason ?? stopReason;
        if (raw.delta?.stop_details) refusalDetails = raw.delta.stop_details;
        usage = { ...usage, ...(raw.usage || {}) };
        break;
      case 'message_stop':
        if (stopReason === 'tool_use' && calls.length) return build();
        break;
      default:
        break;
    }
  }
}

/** Models the installed Claude Code is too old for, this process: served by the direct adapter. */
const appTooOldFor = new Set();
const TOO_OLD = /claude_code_version_too_old|does not support this model; version [\d.]+ or newer is required/i;

/** Keys whose last completed step fell back or refused; next turn starts a clean process. */
const degradedSessions = new Map();
const excisedTurnsByKey = new Map();
const MAX_DEGRADED_KEYS = 256;

function lastUserTurnFingerprint(conversation) {
  if (!Array.isArray(conversation)) return null;
  for (let i = conversation.length - 1; i >= 0; i--) {
    const msg = conversation[i];
    if (msg?.role !== 'user') continue;
    const fp = messageTextFingerprint(msg);
    if (fp) return fp;
  }
  return null;
}

function markSessionDegraded(key, model, conversation) {
  if (!key) return;
  degradedSessions.set(key, model || 'fallback');
  const fp = lastUserTurnFingerprint(conversation);
  if (fp) {
    let set = excisedTurnsByKey.get(key);
    if (!set) { set = new Set(); excisedTurnsByKey.set(key, set); }
    set.add(fp);
  }
  while (degradedSessions.size > MAX_DEGRADED_KEYS) {
    const oldest = degradedSessions.keys().next().value;
    if (oldest === undefined) break;
    degradedSessions.delete(oldest);
  }
  while (excisedTurnsByKey.size > MAX_DEGRADED_KEYS) {
    const oldest = excisedTurnsByKey.keys().next().value;
    if (oldest === undefined) break;
    excisedTurnsByKey.delete(oldest);
  }
}

function applyExcisedHistory(key, conversation, forceExcise) {
  const fps = excisedTurnsByKey.get(key) || null;
  if (!forceExcise && !(fps && fps.size > 0)) return conversation;
  return exciseFlaggedHistory(conversation, { excisedFingerprints: fps });
}

function consumeRecoveredSession(key, storePath, targetModel, onChunk) {
  const recoveredFrom = degradedSessions.get(key) || null;
  if (!recoveredFrom) return null;
  degradedSessions.delete(key);
  if (storePath) clearResumable(key, storePath);
  onChunk?.({
    type: 'provider_recovered',
    from: { provider: 'claude-code', model: recoveredFrom },
    to: { provider: 'claude-code', model: targetModel },
    reason: 'auto_unstick',
  });
  return recoveredFrom;
}

export const isAppTooOld = (error) => TOO_OLD.test(String(error?.message || ''));
export const resetAppVersionMemory = () => appTooOldFor.clear();
export const resetDegradedSessionMemory = () => {
  degradedSessions.clear();
  excisedTurnsByKey.clear();
};

export class ClaudeBinaryAdapter extends BaseAdapter {
  separateUserSteer = true;

  /**
   * @param {object} client   the Claude Code client from LlmService
   * @param {string} model
   * @param {object} [options]  reasoningValue, conversationId; tests: binary, runtimeDir, env
   */
  constructor(client, model, options = {}) {
    super(client, model);
    this.provider = 'claude-code';
    this.options = options;
  }

  deferredToolStyle() { return APP_DEFERRED_STYLE; }

  async call(messages, tools, context = {}) {
    return this.callStream(messages, tools, null, context);
  }

  /** The direct adapter, used for a model this Claude Code is too old for. */
  directAdapter() {
    if (!this.direct) {
      this.direct = this.options.directAdapter
        ? this.options.directAdapter(this.client, this.model, this.options)
        : new AnthropicAdapter(this.client, this.model, 'claude-code', this.options);
    }
    return this.direct;
  }

  async callStream(messages, tools, onChunk, context = {}) {
    if (appTooOldFor.has(this.model)) return this.directAdapter().callStream(messages, tools, onChunk, context);
    try {
      return await this.callApp(messages, tools, onChunk, context);
    } catch (error) {
      if (!isAppTooOld(error)) throw error;
      appTooOldFor.add(this.model);
      console.warn(`[claude-code] The installed Claude Code is too old for ${this.model}; using the direct connection for it. Update Claude Code (claude update) to run it on the app. ${error.message}`);
      return this.directAdapter().callStream(messages, tools, onChunk, context);
    }
  }

  async callApp(messages, tools, onChunk, context = {}) {
    const token = await this.currentToken();
    try {
      return await this.runAppStep(token, messages, tools, onChunk, context);
    } catch (error) {
      if (error?.status !== 401) throw error;
      const refreshed = await this.refreshAfterUnauthorized(token);
      if (!refreshed) throw error;
      return this.runAppStep(refreshed, messages, tools, onChunk, context);
    }
  }

  async tryResumePersistedSession({ key, storePath, conversation, system, token, effort, toolset, onChunk }) {
    if (!storePath) return null;
    const saved = getResumable(key, storePath);
    const savedPlan = saved?.sessionId && saved.sync ? planSync(saved.sync, conversation) : { mode: 'fresh' };
    if (savedPlan.mode !== 'turn') {
      if (saved) clearResumable(key, storePath);
      return null;
    }
    onChunk?.({ type: 'status', text: 'Starting Claude Code…' });
    try {
      const session = await this.startSession({ system, token, effort, toolset, resumeId: saved.sessionId });
      session.sync = saved.sync;
      return { session, plan: savedPlan };
    } catch {
      clearResumable(key, storePath);
      return null;
    }
  }

  async sendAndReadStep(session, plan, { conversation, toolset, context, onChunk }) {
    const added = newToolsNote(toolset, session.knownTools);
    for (const name of added.names) session.knownTools.add(name);
    const noteBlocks = added.note ? [{ type: 'text', text: added.note }] : [];
    const observation = computerObservation(context, 'anthropic');
    // A running session already holds the earlier turns; a fresh replay holds
    // only what fitted in its text.
    session.heldFrom = 0;
    if (plan.mode === 'fresh') {
      const fresh = buildFreshSession(conversation);
      session.heldFrom = fresh.heldFrom;
      session.send([...fresh.blocks, ...imageBlocks(context), ...(observation?.blocks || [])]);
    } else if (plan.mode === 'turn') {
      session.send([...noteBlocks, ...turnContent(plan.messages), ...imageBlocks(context), ...(observation?.blocks || [])]);
    } else {
      const target = observationTarget(plan.results, observation);
      const asMcp = (block) => (block.type === 'image' ? { type: 'image', data: block.source.data, mimeType: block.source.media_type } : { type: 'text', text: block.text });
      plan.results.forEach((result, index) => {
        const last = index === plan.results.length - 1;
        const extra = result.id === target ? observation.blocks.map(asMcp) : [];
        const text = [result.content, last ? plan.note : '', last ? added.note : ''].filter(Boolean).join('\n\n');
        session.deliver(result.id, text, result.isError, extra);
      });
    }
    return readStep(session, onChunk, context?.abortSignal);
  }

  persistResumableSession(key, storePath, session) {
    if (!storePath || !session.sessionId) return;
    const snapshot = { sessionId: session.sessionId, sync: session.sync };
    rememberResumable(key, snapshot, storePath);
    session.resumableHandle = () => (session.sessionId && session.sync
      ? { handle: { sessionId: session.sessionId, sync: session.sync }, storePath }
      : null);
  }

  finishStepSession(key, storePath, session, { conversationId, hasToolCalls, conversation = null }) {
    if (session.desynced) {
      session.kill();
      if (storePath) clearResumable(key, storePath);
      return;
    }
    if ((session.degradedTo || session.refusalTriggered) && !hasToolCalls) {
      markSessionDegraded(key, session.degradedTo || session.model, conversation);
      session.kill();
      if (storePath) clearResumable(key, storePath);
      return;
    }
    this.persistResumableSession(key, storePath, session);
    if (conversationId || hasToolCalls) returnSession(key, session);
    else session.close();
  }

  async runAppStep(token, messages, tools, onChunk, context = {}) {
    const { system, conversation } = splitSystem(messages);
    const toolset = buildToolset(tools);
    const effort = EFFORTS.has(this.options.reasoningValue) ? this.options.reasoningValue : null;
    const conversationId = context?.conversationId || this.options.conversationId || null;
    const key = conversationId
      ? `claude:conversation:${conversationId}`
      : `claude:call:${fingerprintOf(`${system.slice(0, 4000)}\n${conversation[0] ? skeletonOf(conversation[0]) : ''}`)}`;

    const runtimeDir = this.options.runtimeDir || PathManager.getDataPath('claude-runtime');
    const storePath = conversationId ? path.join(runtimeDir, 'claude-resumable.json') : null;

    return withSessionLock(key, async () => {
      let session = takeSession(key);
      const recoveredFrom = consumeRecoveredSession(key, storePath, this.model, onChunk);
      const effectiveConversation = applyExcisedHistory(key, conversation, Boolean(recoveredFrom));
      let plan = session ? planSync(session.sync, effectiveConversation) : { mode: 'fresh' };
      // A tool AGNT loads mid-conversation does not restart the app: it is handed over
      // through use_tool, so the listed tools and the cached prefix stay as they were.
      const changed = session && (session.model !== this.model || session.token !== token || session.effort !== effort
        || session.systemPrompt !== system || toolsWithdrawn(toolset, session.knownTools));

      // A second stdin message can queue behind the unfinished reply.
      // Start at the steered user message instead of reading that stale reply.
      // Also discard a session whose tool call HTTP request closed early so we
      // never drain stale events from a desynced process.
      if (plan.steer || session?.desynced || session?.degradedTo || recoveredFrom) plan = { mode: 'fresh' };
      if (session && plan.mode === 'fresh') {
        session.kill();
        session = null;
        if (storePath) clearResumable(key, storePath);
      }
      if (session && changed && plan.mode === 'turn') {
        const { sessionId, sync } = session;
        await session.closeAndWait();
        onChunk?.({ type: 'status', text: 'Starting Claude Code…' });
        session = await this.startSession({ system, token, effort, toolset, resumeId: sessionId });
        session.sync = sync;
      }

      let resumedFromStore = false;
      if (!session) {
        const restored = await this.tryResumePersistedSession({ key, storePath, conversation: effectiveConversation, system, token, effort, toolset, onChunk });
        if (restored) {
          session = restored.session;
          plan = restored.plan;
          resumedFromStore = true;
        }
      }

      if (!session) {
        onChunk?.({ type: 'status', text: 'Starting Claude Code…' });
        session = await this.startSession({ system, token, effort, toolset });
        plan = { mode: 'fresh' };
      }

      const stepInput = { conversation: effectiveConversation, toolset, context, onChunk };
      let step;
      let stepMode = plan.mode;
      try {
        step = await this.sendAndReadStep(session, plan, stepInput);
      } catch (error) {
        session.kill();
        const retryFresh = resumedFromStore && error?.name !== 'AbortError' && error?.status !== 401 && error?.status !== 429;
        if (!retryFresh) throw error;
        clearResumable(key, storePath);
        onChunk?.({ type: 'status', text: 'Starting Claude Code…' });
        session = await this.startSession({ system, token, effort, toolset });
        stepMode = 'fresh';
        try {
          step = await this.sendAndReadStep(session, { mode: 'fresh' }, stepInput);
        } catch (retryError) {
          session.kill();
          throw retryError;
        }
      }
      session.sync = heldAfterStep({
        conversation: effectiveConversation,
        responseMessage: step.responseMessage,
        toolCalls: step.toolCalls,
        heldFrom: session.heldFrom || 0,
        previous: stepMode === 'fresh' ? null : session.sync,
      });
      this.finishStepSession(key, storePath, session, { conversationId, hasToolCalls: step.toolCalls.length > 0, conversation: effectiveConversation });
      return step;
    });
  }

  formatToolResults(toolExecutionResults) {
    return [{
      role: 'user',
      content: toolExecutionResults.map((result) => ({
        type: 'tool_result',
        tool_use_id: result.tool_call_id,
        ...(result[TOOL_LOAD_FIELD] ? { [TOOL_LOAD_FIELD]: result[TOOL_LOAD_FIELD] } : {}),
        content: typeof result.content === 'string' ? result.content : JSON.stringify(result.content ?? ''),
      })),
    }];
  }

  async currentToken() {
    const connection = this.client?.agntConnection;
    const token = connection ? await connection.getAccessToken() : this.client?.authToken;
    if (!token) throw providerError('Claude Code is not connected.', 401);
    return token;
  }

  async refreshAfterUnauthorized(failedToken) {
    const connection = this.client?.agntConnection;
    if (!connection) return null;
    const current = typeof connection.getAccessToken === 'function' ? await connection.getAccessToken({ autoRefresh: false }) : null;
    if (current && current !== failedToken) return current;
    if (typeof connection.refreshAccessToken !== 'function') return null;
    const result = await connection.refreshAccessToken();
    if (!result?.success) return null;
    const next = result.accessToken || (await connection.getAccessToken({ autoRefresh: false }));
    return next && next !== failedToken ? next : null;
  }

  async startSession({ system, token, effort, toolset, resumeId = null }) {
    const runtimeDir = this.options.runtimeDir || PathManager.getDataPath('claude-runtime');
    const session = new ClaudeSession({
      binary: this.options.binary || resolveClaudeBinary(),
      model: this.model,
      systemPrompt: system,
      token,
      effort,
      resumeId,
      workDir: path.join(runtimeDir, 'work'),
      configDir: path.join(runtimeDir, 'config'),
      env: this.options.env,
    });
    session.setToolset(toolset);
    session.knownTools = toolNamesOf(toolset);
    await session.start();
    return session;
  }
}


