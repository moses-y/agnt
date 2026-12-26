import { describe, it, expect } from 'vitest';
import {
  couldBeUsageCapNotice,
  isUsageCapNotice,
  isTransportErrorNotice,
  isAgyNotice,
  parseTransportErrorNotice,
  transportNoticeError,
  transportRecoveryPrompt,
  usageCapResetMs,
  TRANSPORT_ERROR_CODE,
} from './usageCapNotice.js';
import { parseDurationMs } from '../usageCap.js';

const NOTICE = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h24m21s.';

describe('agy usage notice', () => {
  it('recognises the notice with or without surrounding blank lines', () => {
    expect(isUsageCapNotice(NOTICE)).toBe(true);
    expect(isUsageCapNotice(`\n${NOTICE}\n`)).toBe(true);
    expect(isUsageCapNotice('⚠ Quota reached. Resets in 12m.')).toBe(true);
  });

  it('does not mistake model text for it', () => {
    expect(isUsageCapNotice('The team quota reached its limit. Upgrade your subscription.')).toBe(false);
    expect(isUsageCapNotice('⚠ Note: the API quota is per project.')).toBe(false);
    expect(isUsageCapNotice('⚠ Upgrade your subscription if you need more seats.')).toBe(false);
    expect(isUsageCapNotice(`Here is what agy said: ${NOTICE}`)).toBe(false);
  });

  it('holds only text that could still become the notice', () => {
    expect(couldBeUsageCapNotice('\n')).toBe(true);
    expect(couldBeUsageCapNotice('⚠ Third')).toBe(true);
    expect(couldBeUsageCapNotice('Checking. ')).toBe(false);
  });

  it('reads the reset time', () => {
    expect(usageCapResetMs(NOTICE)).toBe((3 * 3600 + 24 * 60 + 21) * 1000);
    expect(usageCapResetMs('⚠ Quota reached. Resets in 2d 4h.')).toBe((2 * 24 + 4) * 3_600_000);
    expect(usageCapResetMs('⚠ Quota reached. Upgrade your subscription.')).toBeNull();
    expect(parseDurationMs('soon')).toBeNull();
    expect(parseDurationMs('0s')).toBeNull();
  });
});

describe('agy transport error notice', () => {
  const INVALID_ARG = '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';

  it('recognises mid-stream transport errors with or without surrounding blank lines', () => {
    expect(parseTransportErrorNotice(`\n${INVALID_ARG}\n`)).toEqual({
      text: INVALID_ARG,
      grpcStatus: 'INVALID_ARGUMENT',
      httpStatus: 400,
      detail: 'Request contains an invalid argument.',
      retryable: true,
    });
    expect(parseTransportErrorNotice('⚠ UNAVAILABLE (code 503): Service unavailable.')).toMatchObject({
      grpcStatus: 'UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
    expect(isTransportErrorNotice(INVALID_ARG)).toBe(true);
    expect(isAgyNotice(INVALID_ARG)).toBe(true);
  });

  it('marks permanent schema and non-transient statuses as non-retryable', () => {
    expect(parseTransportErrorNotice('⚠ INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].function_declarations[0]: invalid')).toMatchObject({
      grpcStatus: 'INVALID_ARGUMENT',
      httpStatus: 400,
      retryable: false,
    });
    expect(parseTransportErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded.')).toMatchObject({
      grpcStatus: 'RESOURCE_EXHAUSTED',
      httpStatus: 429,
      retryable: false,
    });
    expect(parseTransportErrorNotice('⚠ UNAUTHENTICATED (code 401): Token expired.')).toMatchObject({
      grpcStatus: 'UNAUTHENTICATED',
      httpStatus: 401,
      retryable: false,
    });
  });

  it('does not mistake ordinary prose for a transport error notice', () => {
    expect(isTransportErrorNotice('⚠ Note: the API quota is per project.')).toBe(false);
    expect(isTransportErrorNotice('Here is the error: ⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.')).toBe(false);
    expect(isTransportErrorNotice('INVALID_ARGUMENT (code 400): Request contains an invalid argument.')).toBe(false);
  });

  it('builds structured transport errors with discardPartialContent and batch-narrowing recovery prompts', () => {
    const parsed = parseTransportErrorNotice(INVALID_ARG);
    const err = transportNoticeError(parsed);
    expect(err).toMatchObject({
      message: INVALID_ARG,
      code: TRANSPORT_ERROR_CODE,
      status: 400,
      grpcStatus: 'INVALID_ARGUMENT',
      discardPartialContent: true,
    });
    expect(transportRecoveryPrompt(parsed)).toMatch(/1-2 smaller tool calls/i);

    const authErr = transportNoticeError(parseTransportErrorNotice('⚠ UNAUTHENTICATED (code 401): Not signed in.'));
    expect(authErr).toMatchObject({ code: 'ANTIGRAVITY_AUTH_REQUIRED', status: 401, discardPartialContent: true });
  });
});
