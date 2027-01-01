/**
 * Scrubs upstream LLM provider API keys from child shell environments.
 */
export const SCRUBBED_PROVIDER_ENV_KEYS = Object.freeze([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
]);

/** Returns a shallow copy of env with upstream provider API keys removed. */
export function sanitizeShellEnv(env, { allowProviderKeys = false } = {}) {
  const clean = { ...(env || {}) };
  if (allowProviderKeys) return clean;
  for (const key of SCRUBBED_PROVIDER_ENV_KEYS) {
    delete clean[key];
  }
  return clean;
}

export default { SCRUBBED_PROVIDER_ENV_KEYS, sanitizeShellEnv };
