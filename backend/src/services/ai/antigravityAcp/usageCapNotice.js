/**
 * agy reports upstream failures (quota caps and transport errors) as ordinary
 * message text opening with a warning sign, e.g.:
 *
 *   ⚠ Third-party quota reached. Please switch to Gemini models or upgrade
 *   your subscription to increase your limits. Resets in 3h24m21s.
 *   ⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.
 *
 * Checking the warning sign plus structured wording keeps ordinary model prose
 * about quotas or status codes from being mistaken for an agy notice.
 */
import { parseDurationMs } from '../usageCap.js';

const WARNING_SIGN = '⚠';
const QUOTA_REACHED = /\bquota reached\b/i;
const NOTICE_FOLLOW_UP = /\bupgrade your subscription\b|\bresets in\b/i;
const RESET = /\bresets in\s+((?:\d+\s*[dhms]\s*)+)/i;

export const TRANSPORT_ERROR_CODE = 'PROVIDER_TRANSPORT_ERROR';

const TRANSPORT_ERROR_NOTICE = new RegExp(
  `^${WARNING_SIGN}\\s*(INVALID_ARGUMENT|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|ABORTED|UNKNOWN|FAILED_PRECONDITION|DATA_LOSS|PERMISSION_DENIED|UNAUTHENTICATED|NOT_FOUND)\\s*\\((?:code|HTTP)\\s+(\\d{3})\\)\\s*:\\s*([\\s\\S]+)$`,
  'i',
);

const RETRYABLE_GRPC_STATUSES = new Set([
  'INVALID_ARGUMENT',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
  'ABORTED',
  'UNKNOWN',
]);

// Schema or static request-shape rejections will fail identically on retry.
const PERMANENT_INVALID_ARG_DETAIL = /GenerateContentRequest\.tools|function_declarations|invalid model/i;

/** True while `text` could still turn out to be a notice: blank, or opening with the warning sign. */
export function couldBeUsageCapNotice(text) {
  const lead = String(text || '').trimStart();
  return lead === '' || lead.startsWith(WARNING_SIGN);
}

export function isUsageCapNotice(text) {
  const trimmed = String(text || '').trim();
  return trimmed.startsWith(WARNING_SIGN) && QUOTA_REACHED.test(trimmed) && NOTICE_FOLLOW_UP.test(trimmed);
}

/**
 * Parse an agy transport error banner such as
 * `⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.`
 * @returns {{ text: string, grpcStatus: string, httpStatus: number, detail: string, retryable: boolean } | null}
 */
export function parseTransportErrorNotice(text) {
  const trimmed = String(text || '').trim();
  const match = TRANSPORT_ERROR_NOTICE.exec(trimmed);
  if (!match) return null;
  const grpcStatus = match[1].toUpperCase();
  const httpStatus = Number(match[2]);
  const detail = match[3].trim();
  const retryable = RETRYABLE_GRPC_STATUSES.has(grpcStatus)
    && !(grpcStatus === 'INVALID_ARGUMENT' && PERMANENT_INVALID_ARG_DETAIL.test(detail));
  return { text: trimmed, grpcStatus, httpStatus, detail, retryable };
}

export function isTransportErrorNotice(text) {
  return parseTransportErrorNotice(text) !== null;
}

export function isAgyNotice(text) {
  return isUsageCapNotice(text) || isTransportErrorNotice(text);
}

export function transportNoticeError(notice) {
  const error = new Error(notice.text);
  error.code = notice.grpcStatus === 'UNAUTHENTICATED' ? 'ANTIGRAVITY_AUTH_REQUIRED' : TRANSPORT_ERROR_CODE;
  error.status = notice.httpStatus;
  error.grpcStatus = notice.grpcStatus;
  error.discardPartialContent = true;
  return error;
}

export function transportRecoveryPrompt(notice) {
  if (notice.grpcStatus === 'INVALID_ARGUMENT') {
    return (
      'Your previous response was interrupted mid-stream by a transient backend INVALID_ARGUMENT (400) error, '
      + 'and any tool calls you were emitting were not executed. Continue from where you left off without '
      + 'repeating narration you already wrote. Issue at most 1-2 smaller tool calls per step rather than a '
      + 'large parallel batch.'
    );
  }
  return (
    `Your previous response was interrupted mid-stream by a transient backend ${notice.grpcStatus} (${notice.httpStatus}) error, `
    + 'and any tool calls you were emitting were not executed. Continue from where you left off without '
    + 'repeating narration you already wrote.'
  );
}

/** @returns {number|null} milliseconds until the allowance resets, when the notice says. */
export function usageCapResetMs(text) {
  const match = RESET.exec(String(text || ''));
  return match ? parseDurationMs(match[1]) : null;
}
