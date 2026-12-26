/**
 * Orchestrator-injected async control parameters accepted on any tool call
 * regardless of whether the tool's JSON schema lists them.
 */
export const ASYNC_CONTROL_PARAMS = Object.freeze([
  '_executeAsync',
  '_estimatedMinutes',
  '_interval',
  '_stopAfter',
  '_duration',
  '_delayFirst',
]);

/**
 * Remove orchestrator control params from an argument object.
 * Returns a new object; the input is never mutated.
 */
export function stripControlParams(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = { ...args };
  for (const key of ASYNC_CONTROL_PARAMS) delete out[key];
  return out;
}
