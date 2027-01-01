/**
 * Display parser for system-initiated follow-up turns (async tool completions,
 * failures, progress updates, batched updates, and goal completion/failure
 * reports).
 *
 * Stored as real `role: 'user'` messages so the provider transcript and prompt
 * cache stay intact across turns; rendered as a compact centered status pill
 * instead of a right-aligned user bubble because the user did not type them.
 *
 * Display only: message content is never mutated.
 */

const ASYNC_SINGLE_RE = /^\[System: Async tool (completed|finished with errors|failed|progress update)\]/;
const BATCH_RE = /^\[System: (\d+) (async tools finished|background updates)\]/;
const GOAL_RE = /^\[System: Goal (completed|did not pass)[^\]]*\]/;

function extractField(content, label) {
  const match = new RegExp(`^${label}:\\s*(.+)$`, 'm').exec(content);
  return match ? match[1].trim() : null;
}

/**
 * Parse a system follow-up trigger message into compact pill metadata, or null
 * for ordinary user messages, assistant replies, and sub-chat handbacks.
 *
 * @param {object|null} message
 * @returns {{ kind: string, status: 'done'|'problem'|'progress', label: string, detail: string|null }|null}
 */
export function systemFollowupOf(message) {
  if (message?.role !== 'user' || typeof message.content !== 'string') return null;
  const content = message.content.trimStart();
  if (!content.startsWith('[System: ')) return null;

  const asyncMatch = ASYNC_SINGLE_RE.exec(content);
  if (asyncMatch) {
    const outcome = asyncMatch[1];
    const toolName = extractField(content, 'Tool') || 'Background tool';
    const duration = extractField(content, 'Duration');
    if (outcome === 'completed') {
      return {
        kind: 'async_tool',
        status: 'done',
        label: `${toolName} finished`,
        detail: duration || null,
      };
    }
    if (outcome === 'progress update') {
      return {
        kind: 'async_tool',
        status: 'progress',
        label: `${toolName} progress update`,
        detail: null,
      };
    }
    return {
      kind: 'async_tool',
      status: 'problem',
      label: outcome === 'failed' ? `${toolName} failed` : `${toolName} finished with errors`,
      detail: duration || null,
    };
  }

  const batchMatch = BATCH_RE.exec(content);
  if (batchMatch) {
    const count = Number(batchMatch[1]);
    const hasProblem = /ASYNC TOOL (?:FAILED|FINISHED WITH ERROR)|GOAL NEEDS ATTENTION/i.test(content);
    const kindLabel = batchMatch[2] === 'async tools finished'
      ? `${count} background tools finished`
      : `${count} background updates`;
    return {
      kind: 'batch',
      status: hasProblem ? 'problem' : 'done',
      label: kindLabel,
      detail: hasProblem ? 'includes errors' : null,
    };
  }

  const goalMatch = GOAL_RE.exec(content);
  if (goalMatch) {
    const passed = goalMatch[1] === 'completed' && !/⚠️ GOAL NEEDS REVIEW/.test(content);
    const titleMatch = /(?:GOAL VALIDATED|GOAL NEEDS REVIEW|GOAL NEEDS ATTENTION):\s*"([^"]+)"/.exec(content);
    const title = titleMatch ? titleMatch[1] : 'Goal';
    return {
      kind: 'goal',
      status: passed ? 'done' : 'problem',
      label: passed ? `Goal completed · ${title}` : `Goal needs attention · ${title}`,
      detail: null,
    };
  }

  return null;
}

export default { systemFollowupOf };
