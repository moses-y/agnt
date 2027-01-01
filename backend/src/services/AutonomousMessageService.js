/**
 * Autonomous Message Service
 *
 * Routes background follow-ups (async tool completions/failures/progress, goal
 * completions/failures) through the real orchestrator turn pipeline
 * (`orchestrator.executeChatSegment`) rather than running an independent shadow
 * LLM loop.
 *
 * Every follow-up turn therefore participates in:
 * - `activeRuns` registration (mutual exclusion, live SSE reattach, Stop/cancel)
 * - mid-run user steering (`pendingSteers`)
 * - full prompt-cache preservation (frozen system sections, stable tools,
 *   native history rehydration, warm Antigravity/Claude sessions, cache telemetry)
 * - unified persistence (`AgentExecutionModel`, `ConversationLogModel`,
 *   `persistTurnTranscript`, `conversationManager`, `conversationStateStore`)
 */

import { randomUUID } from 'crypto';
import conversationManager from './ConversationManager.js';
import { hasActiveRun } from './orchestrator/activeRuns.js';
import { createHeadlessTransport } from './orchestrator/headlessTransport.js';
import { loadConversationState } from './orchestrator/conversationStateStore.js';
import { pickPageContext } from '../utils/shared/pageContext.js';
import { inspectAsyncResult } from '../utils/shared/asyncResultInspector.js';
import { invokePort } from '../utils/runtimePorts.js';
import log from '../utils/logger.js';
import ConversationLogModel from '../models/ConversationLogModel.js';
import { getSessionToken } from './auth/sessionTokenCache.js';

export const DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS = 25;
export const MAX_AUTONOMOUS_TOOL_ROUNDS_CEILING = 50;

// Keep single and batched follow-up trigger messages strictly under
// activeRuns.js's 20,000-char userMessage replay cap so reattached clients
// store and resend the exact bytes cached by the provider.
export const MAX_INLINE_RESULT_CHARS = 12_000;
export const MAX_TRIGGER_MESSAGE_CHARS = 18_000;
const DEFAULT_BATCH_MS = 350;
const DEFAULT_CONTEXT_RETRIES = 6;
const DEFAULT_CONTEXT_RETRY_DELAY_MS = 1000;

export function resolveAutonomousToolRounds(context) {
  const configured = Number(context?.maxToolRounds);
  if (Number.isInteger(configured) && configured > 0) {
    return Math.min(configured, MAX_AUTONOMOUS_TOOL_ROUNDS_CEILING);
  }
  return DEFAULT_MAX_AUTONOMOUS_TOOL_ROUNDS;
}

export function buildAutonomousAdapterOptions(context, conversationId) {
  return {
    conversationId,
    ...(context?.reasoningEnabled !== undefined ? { reasoningEnabled: context.reasoningEnabled } : {}),
    ...(context?.reasoningValue !== undefined ? { reasoningValue: context.reasoningValue } : {}),
  };
}

export function buildRoundCapNotice(maxRounds) {
  return {
    role: 'user',
    content: `[System: Autonomous follow-up reached its ${maxRounds}-round tool limit. Do not call any more tools in this reply. Summarize what you completed so far and clearly state what remains so the user can continue on the next turn.]`,
  };
}

function clipText(text, maxChars, suffix = '\n[...truncated — inspect the tool card or output for full details]') {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, keep)}${suffix}`;
}

function formatBoundedJson(value, maxChars = MAX_INLINE_RESULT_CHARS) {
  let serialized;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch {
    serialized = String(value);
  }
  return clipText(serialized ?? 'null', maxChars);
}

/**
 * Coalesce one or more queued system follow-up triggers into a single user-role
 * message whose length stays strictly below the replay truncation threshold.
 */
export function buildBatchedTriggerMessage(messages) {
  const valid = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0);
  if (valid.length === 0) return null;
  if (valid.length === 1) {
    return { role: 'user', content: clipText(valid[0].content, MAX_TRIGGER_MESSAGE_CHARS) };
  }

  const allAsyncTools = valid.every((m) => /^\[System: Async tool /i.test(m.content.trimStart()));
  const heading = allAsyncTools
    ? `[System: ${valid.length} async tools finished]`
    : `[System: ${valid.length} background updates]`;

  const overhead = heading.length + 500;
  const perItemBudget = Math.max(1000, Math.floor((MAX_TRIGGER_MESSAGE_CHARS - overhead) / valid.length));
  const sections = valid.map((m, idx) => `--- ${idx + 1} of ${valid.length} ---\n${clipText(m.content, perItemBudget)}`);

  const combined = `${heading}\n\n${sections.join('\n\n')}\n\nINSTRUCTIONS:\n` +
    `Multiple background updates arrived while the conversation was busy. Address all ${valid.length} updates in ONE concise response. ` +
    `Report any failures honestly without claiming success, and continue with the next approved step if the user already requested one.`;

  return { role: 'user', content: clipText(combined, MAX_TRIGGER_MESSAGE_CHARS) };
}

/** Surface page context without per-turn spoken/texted registers. */
function pickPageContextForFollowup(context) {
  const page = pickPageContext(context);
  delete page.voiceMode;
  delete page.textMode;
  return page;
}

function serializeEnabledTools(enabledTools) {
  if (enabledTools instanceof Set) return [...enabledTools];
  if (Array.isArray(enabledTools)) return [...enabledTools];
  return undefined;
}

function buildFollowupRequestBody({ conversationId, history, triggerMessage, context }) {
  const provider = context.normalizedProvider || context.provider || undefined;
  const model = context.model || undefined;
  const hasModelPin = Boolean(provider && model);
  const enabledTools = serializeEnabledTools(context.enabledTools);

  return {
    ...pickPageContextForFollowup(context),
    ...(context._turnSkill || {}),
    conversationId,
    messages: [...history, triggerMessage],
    userMessageId: `msg-auto-trigger-${Date.now()}-${randomUUID().slice(0, 8)}`,
    ...(hasModelPin ? { provider, model, routingMode: 'pinned' } : { routingMode: 'default' }),
    persistDefault: false,
    ...(context.reasoningEnabled !== undefined ? { reasoningEnabled: context.reasoningEnabled } : {}),
    ...(context.reasoningValue !== undefined ? { reasoningValue: context.reasoningValue } : {}),
    ...(enabledTools !== undefined ? { enabledTools } : {}),
    _isSystemFollowup: true,
  };
}

class AutonomousMessageService {
  constructor() {
    this.messageQueue = new Map(); // conversationId -> Array<{ message, userId? }>
    this.processing = new Set(); // conversationIds currently draining
    this.batchTimers = new Map(); // conversationId -> timeout handle
    this.cancelEpochs = new Map(); // conversationId -> monotonic cancel counter
    this.batchMs = DEFAULT_BATCH_MS;
    this.throttleMs = 0; // Kept for backwards compatibility with callers/tests
    this.contextRetryAttempts = DEFAULT_CONTEXT_RETRIES;
    this.contextRetryDelayMs = DEFAULT_CONTEXT_RETRY_DELAY_MS;
    this.executeSegment = (input, ctx) => invokePort('orchestrator.executeChatSegment', input, ctx);
  }

  /**
   * Trigger autonomous AI message for async tool progress
   */
  async triggerToolProgress(conversationId, eventData) {
    const { toolCallId, functionName, progress, executionId, userId } = eventData;

    log(`[AutonomousMessage] Triggering follow-up for tool progress: ${functionName}`);

    const systemMessage = {
      role: 'user',
      content: `[System: Async tool progress update]\n\n🔄 ASYNC TOOL PROGRESS UPDATE\n\nTool: ${functionName}\nExecution ID: ${executionId}\nTool Call ID: ${toolCallId}\n\nProgress Data:\n${formatBoundedJson(progress)}\n\nINSTRUCTIONS:\nYou should now inform the user about this progress update in a natural, concise way.\nFormat the progress data in a user-friendly manner.\nKeep your response brief (1-2 sentences) since this is a progress update.`,
    };

    await this.triggerAutonomousMessage(conversationId, systemMessage, { userId });
  }

  /**
   * Trigger autonomous AI message for async tool completion
   */
  async triggerToolCompletion(conversationId, eventData) {
    const { toolCallId, functionName, result, executionId, duration, userId } = eventData;

    log(`[AutonomousMessage] Triggering follow-up for tool completion: ${functionName}`);

    // Outer status reaching this handler is always "completed" (the queue
    // ran the tool to the end). Inspect the inner payload so the directive
    // matches the actual outcome instead of always celebrating success.
    const inspection = inspectAsyncResult(result);
    const headline = inspection.ok
      ? '[System: Async tool completed]'
      : '[System: Async tool finished with errors]';
    const banner = inspection.ok
      ? '✅ ASYNC TOOL COMPLETED'
      : '⚠️ ASYNC TOOL FINISHED WITH ERROR';
    const instructions = inspection.ok
      ? 'The async tool completed successfully. Report the outcome clearly and concisely, confirm the completion, and continue with the next approved step if the user already requested one.'
      : `The async tool ran but the operation FAILED${inspection.errorSummary ? ` (${inspection.errorSummary})` : ''}.\nInform the user about the failure clearly and honestly using the error details in the result above.\nDo NOT claim success. Suggest a sensible next step or fix if appropriate.`;

    const systemMessage = {
      role: 'user',
      content: `${headline}\n\n${banner}\n\nTool: ${functionName}\nExecution ID: ${executionId}\nTool Call ID: ${toolCallId}\nDuration: ${Math.round((duration || 0) / 1000)} seconds\n\nResult:\n${formatBoundedJson(result)}\n\nINSTRUCTIONS:\n${instructions}`,
    };

    await this.triggerAutonomousMessage(conversationId, systemMessage, { userId });
  }

  /**
   * Trigger autonomous AI message for async tool failure
   */
  async triggerToolFailure(conversationId, eventData) {
    const { toolCallId, functionName, error, executionId, userId } = eventData;

    log(`[AutonomousMessage] Triggering follow-up for tool failure: ${functionName}`);

    const errorText = clipText(typeof error === 'string' ? error : String(error ?? 'Unknown error'), MAX_INLINE_RESULT_CHARS);
    const systemMessage = {
      role: 'user',
      content: `[System: Async tool failed]\n\n❌ ASYNC TOOL FAILED\n\nTool: ${functionName}\nExecution ID: ${executionId}\nTool Call ID: ${toolCallId}\n\nError:\n${errorText}\n\nINSTRUCTIONS:\nThe async tool has failed. Inform the user about the error in a helpful way.\nBe empathetic and suggest potential solutions or next steps if appropriate.`,
    };

    await this.triggerAutonomousMessage(conversationId, systemMessage, { userId });
  }

  /**
   * Enqueue a follow-up trigger and schedule a single serialized turn when idle.
   */
  async triggerAutonomousMessage(conversationId, systemMessage, options = {}) {
    if (!conversationId || !systemMessage || typeof systemMessage.content !== 'string' || !systemMessage.content.trim()) {
      return;
    }

    const userId = typeof options === 'object' && options ? options.userId || null : null;
    this.queueMessage(conversationId, systemMessage, userId);

    if (hasActiveRun(conversationId) || this.processing.has(conversationId)) {
      log(`[AutonomousMessage] Deferring follow-up for ${conversationId} (turn already in flight)`);
      return;
    }

    if (this.batchMs <= 0) {
      await this.drainConversation(conversationId);
      return;
    }

    this.scheduleDrain(conversationId);
  }

  scheduleDrain(conversationId) {
    if (!conversationId || this.batchTimers.has(conversationId)) return;
    const delay = Math.max(0, Number(this.batchMs) || 0);
    const timer = setTimeout(() => {
      this.batchTimers.delete(conversationId);
      this.drainConversation(conversationId).catch((err) => {
        console.error(`[AutonomousMessage] Failed to drain follow-up for ${conversationId}:`, err);
      });
    }, delay);
    timer.unref?.();
    this.batchTimers.set(conversationId, timer);
  }

  /**
   * Drop any queued/batching follow-ups for `conversationId`.
   * @returns {number} count of dropped queued entries
   */
  clearPending(conversationId, userId = null) {
    if (!conversationId) return 0;
    const queue = this.messageQueue.get(conversationId);
    if (userId != null) {
      const ownerId = conversationManager.get(conversationId)?.userId
        ?? queue?.find((entry) => entry.userId != null)?.userId
        ?? null;
      if (ownerId != null && String(ownerId) !== String(userId)) return 0;
    }
    this.cancelEpochs.set(conversationId, (this.cancelEpochs.get(conversationId) || 0) + 1);
    const timer = this.batchTimers.get(conversationId);
    if (timer) {
      clearTimeout(timer);
      this.batchTimers.delete(conversationId);
    }
    const dropped = queue ? queue.length : 0;
    this.messageQueue.delete(conversationId);
    if (dropped > 0) {
      log(`[AutonomousMessage] Cleared ${dropped} pending follow-up(s) for ${conversationId}`);
    }
    return dropped;
  }

  /**
   * Resolve in-memory conversation context, falling back to persisted log +
   * prefix state when a conversation has aged out of memory or after restart.
   */
  async _resolveContext(conversationId, hintUserId, epoch) {
    const attempts = Math.max(1, this.contextRetryAttempts);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (this._isStaleOrBusy(conversationId, epoch)) return null;

      const live = conversationManager.get(conversationId);
      if (live) return live;

      if (hintUserId) {
        const recovered = await this._loadColdContext(conversationId, hintUserId);
        if (recovered) return recovered;
      }

      if (attempt + 1 < attempts && this.contextRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.contextRetryDelayMs));
      }
    }
    return null;
  }

  async _loadColdContext(conversationId, userId) {
    try {
      const [convLog, savedState] = await Promise.all([
        ConversationLogModel.getByConversationId(conversationId, userId),
        loadConversationState(conversationId).catch(() => null),
      ]);
      if (!convLog) return null;
      return {
        ...(savedState || {}),
        userId,
        chatType: 'orchestrator',
        messages: Array.isArray(convLog.messages) ? convLog.messages : [],
      };
    } catch (err) {
      log(`[AutonomousMessage] Cold context lookup failed for ${conversationId}: ${err?.message || err}`);
      return null;
    }
  }

  _isStaleOrBusy(conversationId, epoch) {
    return hasActiveRun(conversationId) || (this.cancelEpochs.get(conversationId) || 0) !== epoch;
  }

  _resolveAuthToken(context) {
    if (context?.userId) {
      const sessionToken = getSessionToken(context.userId);
      if (sessionToken) return `Bearer ${sessionToken}`;
    }
    return context?.authToken || null;
  }

  /**
   * Coalesce all queued triggers for `conversationId` into ONE real chat turn.
   */
  async drainConversation(conversationId) {
    if (!conversationId || hasActiveRun(conversationId) || this.processing.has(conversationId)) return;
    const queue = this.messageQueue.get(conversationId);
    if (!queue || queue.length === 0) return;

    const epoch = this.cancelEpochs.get(conversationId) || 0;
    const hintUserId = queue.find((entry) => entry.userId)?.userId || null;

    this.processing.add(conversationId);
    let outcome = null;

    try {
      const context = await this._resolveContext(conversationId, hintUserId, epoch);
      if (this._isStaleOrBusy(conversationId, epoch)) return;
      if (!context) {
        log(`[AutonomousMessage] Skipping follow-up — conversation ${conversationId} context unavailable`);
        this.messageQueue.delete(conversationId);
        return;
      }

      const currentQueue = this.messageQueue.get(conversationId);
      if (!currentQueue || currentQueue.length === 0) return;

      const batch = currentQueue.splice(0);
      this.messageQueue.delete(conversationId);

      const triggerMessage = buildBatchedTriggerMessage(batch.map((entry) => entry.message));
      if (!triggerMessage) return;

      const history = (Array.isArray(context.messages) ? context.messages : [])
        .filter((m) => m && m.role && m.role !== 'system');
      const body = buildFollowupRequestBody({ conversationId, history, triggerMessage, context });
      const authToken = this._resolveAuthToken(context);
      const chatType = context.chatType || 'orchestrator';
      const maxToolRounds = resolveAutonomousToolRounds(context);

      log(`[AutonomousMessage] Starting follow-up turn for ${conversationId} (${batch.length} trigger(s), maxToolRounds=${maxToolRounds})`);

      outcome = await this.executeSegment(
        {
          userId: context.userId,
          authToken,
          files: [],
          body,
          chatType,
          originClientId: null,
          transport: createHeadlessTransport(),
          internalRuntime: { profile: 'ui', limits: { maxToolRounds } },
        },
        { parentExecutionId: context.agentExecutionId || null },
      );

      log(`[AutonomousMessage] Completed follow-up turn for ${conversationId} (status=${outcome?.status || 'done'})`);
    } catch (error) {
      console.error(`[AutonomousMessage] Follow-up turn failed for ${conversationId}:`, error);
    } finally {
      this.processing.delete(conversationId);
      const cancelled = outcome?.status === 'cancelled' || (this.cancelEpochs.get(conversationId) || 0) !== epoch;
      const remaining = this.messageQueue.get(conversationId);
      if (!cancelled && remaining && remaining.length > 0 && !hasActiveRun(conversationId)) {
        if (this.batchMs <= 0) {
          Promise.resolve().then(() => this.drainConversation(conversationId)).catch((err) => {
            console.error(`[AutonomousMessage] Follow-up re-drain failed for ${conversationId}:`, err);
          });
        } else {
          this.scheduleDrain(conversationId);
        }
      }
    }
  }

  /**
   * Queue a message for later processing.
   */
  queueMessage(conversationId, systemMessage, userId = null) {
    if (!this.messageQueue.has(conversationId)) {
      this.messageQueue.set(conversationId, []);
    }
    this.messageQueue.get(conversationId).push({ message: systemMessage, userId });
    log(`[AutonomousMessage] Queued follow-up for ${conversationId} (queue size: ${this.messageQueue.get(conversationId).length})`);
  }

  /**
   * Called by turnFinalizer once an interactive turn finishes and stores its
   * latest history/provider context. Drains any queued follow-ups that were
   * deferred while that turn was active.
   */
  onConversationTurnEnded(conversationId) {
    if (!conversationId || this.processing.has(conversationId) || hasActiveRun(conversationId)) return;
    const queue = this.messageQueue.get(conversationId);
    if (!queue || queue.length === 0) return;

    if (this.batchMs <= 0) {
      Promise.resolve()
        .then(() => this.drainConversation(conversationId))
        .catch((err) => {
          console.error(`[AutonomousMessage] Failed to flush deferred follow-up for ${conversationId}:`, err);
        });
      return;
    }

    this.scheduleDrain(conversationId);
  }

  /**
   * Process next queued batch for conversation (retained for callers/tests).
   */
  async processNextQueuedMessage(conversationId) {
    await this.drainConversation(conversationId);
  }

  /**
   * Get statistics.
   */
  getStats() {
    return {
      processing: this.processing.size,
      queued: Array.from(this.messageQueue.values()).reduce((sum, q) => sum + q.length, 0),
      queuedByConversation: Object.fromEntries(
        Array.from(this.messageQueue.entries()).map(([id, queue]) => [id, queue.length])
      ),
    };
  }
}

const autonomousMessageService = new AutonomousMessageService();
export default autonomousMessageService;
