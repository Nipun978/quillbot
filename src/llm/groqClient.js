import { LlmClient } from './llmClient.js';

/**
 * Backwards-compatible wrapper so all existing imports/tests using `GroqClient`
 * seamlessly benefit from the multi-provider `LlmClient` engine.
 */
export class GroqClient extends LlmClient {
  constructor(config = {}, cwd = process.cwd(), quotaManager = null, options = {}) {
    super(config, cwd, quotaManager, options);
  }
}

export { LlmClient };
