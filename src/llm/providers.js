export const PROVIDER_IDS = [
  'groq',
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
  'deepseek',
  'mistral',
  'xai',
  'ollama',
  'lmstudio',
  'custom'
];

export const PROVIDER_PRESETS = {
  groq: {
    id: 'groq',
    label: 'Groq',
    adapter: 'openai-compat',
    baseUrl: 'https://api.groq.com/openai/v1',
    envKey: 'GROQ_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'gsk_...',
    consoleUrl: 'https://console.groq.com/keys',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: true,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'openai/gpt-oss-120b',
      small: 'openai/gpt-oss-20b'
    },
    suggestedModels: [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'qwen/qwen3.8-27b'
    ]
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'sk-...',
    consoleUrl: 'https://platform.openai.com/api-keys',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: true,
    supportsPromptCaching: true,
    supportsModelListing: true,
    tokenLimitParam: 'auto',
    defaultModels: {
      large: 'gpt-4.1',
      small: 'gpt-4.1-mini'
    },
    suggestedModels: [
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-4.1-nano',
      'gpt-4o',
      'gpt-4o-mini',
      'o3-mini',
      'o4-mini',
      'gpt-5',
      'gpt-5-mini'
    ]
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    adapter: 'anthropic-native',
    baseUrl: 'https://api.anthropic.com',
    envKey: 'ANTHROPIC_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'sk-ant-...',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    supportsStreamUsage: true,
    supportsJsonMode: false,
    supportsReasoningEffort: false,
    supportsPromptCaching: true,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'claude-sonnet-4-20250514',
      small: 'claude-3-5-haiku-20241022'
    },
    suggestedModels: [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-sonnet-4-20250514',
      'claude-3-7-sonnet-20250219',
      'claude-3-5-sonnet-20241022',
      'claude-3-5-haiku-20241022'
    ]
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    adapter: 'openai-compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    envKey: 'GEMINI_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'AIza...',
    consoleUrl: 'https://aistudio.google.com/apikey',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: true,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'gemini-2.5-pro',
      small: 'gemini-2.5-flash'
    },
    suggestedModels: [
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash'
    ]
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    adapter: 'openai-compat',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'sk-or-...',
    consoleUrl: 'https://openrouter.ai/keys',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: true,
    supportsPromptCaching: true,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'anthropic/claude-sonnet-4',
      small: 'google/gemini-2.5-flash'
    },
    suggestedModels: [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1',
      'google/gemini-2.5-pro',
      'google/gemini-2.5-flash',
      'deepseek/deepseek-chat-v3-0324',
      'meta-llama/llama-3.3-70b-instruct'
    ]
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    adapter: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'sk-...',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: true,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'deepseek-chat',
      small: 'deepseek-chat'
    },
    suggestedModels: [
      'deepseek-chat',
      'deepseek-reasoner'
    ]
  },
  mistral: {
    id: 'mistral',
    label: 'Mistral AI',
    adapter: 'openai-compat',
    baseUrl: 'https://api.mistral.ai/v1',
    envKey: 'MISTRAL_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: '...',
    consoleUrl: 'https://console.mistral.ai/api-keys/',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'mistral-large-latest',
      small: 'mistral-small-latest'
    },
    suggestedModels: [
      'mistral-large-latest',
      'mistral-medium-latest',
      'mistral-small-latest',
      'ministral-8b-latest'
    ]
  },
  xai: {
    id: 'xai',
    label: 'xAI (Grok)',
    adapter: 'openai-compat',
    baseUrl: 'https://api.x.ai/v1',
    envKey: 'XAI_API_KEY',
    requiresApiKey: true,
    isLocal: false,
    keyPrefixHint: 'xai-...',
    consoleUrl: 'https://console.x.ai',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: true,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'grok-3',
      small: 'grok-3-mini'
    },
    suggestedModels: [
      'grok-3',
      'grok-3-mini',
      'grok-2-latest'
    ]
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama (Local Chat)',
    adapter: 'openai-compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    envKey: '',
    requiresApiKey: false,
    isLocal: true,
    keyPrefixHint: 'Not required',
    consoleUrl: 'https://ollama.com',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'llama3.2',
      small: 'llama3.2'
    },
    suggestedModels: []
  },
  lmstudio: {
    id: 'lmstudio',
    label: 'LM Studio (Local)',
    adapter: 'openai-compat',
    baseUrl: 'http://127.0.0.1:1234/v1',
    envKey: '',
    requiresApiKey: false,
    isLocal: true,
    keyPrefixHint: 'Not required',
    consoleUrl: 'https://lmstudio.ai',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: 'local-model',
      small: 'local-model'
    },
    suggestedModels: []
  },
  custom: {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    adapter: 'openai-compat',
    baseUrl: '',
    envKey: '',
    requiresApiKey: false,
    isLocal: false,
    keyPrefixHint: 'Optional API key',
    consoleUrl: '',
    supportsStreamUsage: true,
    supportsJsonMode: true,
    supportsReasoningEffort: false,
    supportsPromptCaching: false,
    supportsModelListing: true,
    tokenLimitParam: 'max_tokens',
    defaultModels: {
      large: '',
      small: ''
    },
    suggestedModels: []
  }
};

export function getProviderPreset(providerId = 'groq') {
  const key = String(providerId || 'groq').trim().toLowerCase();
  return PROVIDER_PRESETS[key] || PROVIDER_PRESETS.custom;
}

export function isValidProviderId(providerId = '') {
  return PROVIDER_IDS.includes(String(providerId || '').trim().toLowerCase());
}

/**
 * Normalizes provider base URLs.
 * Importantly, preserves groq-sdk compatibility where a bare origin like
 * `http://127.0.0.1:PORT` becomes `http://127.0.0.1:PORT/openai/v1` for Groq.
 */
export function normalizeBaseUrl(providerId = 'groq', rawBaseUrl = '') {
  const preset = getProviderPreset(providerId);
  let url = String(rawBaseUrl || '').trim();
  if (!url) return preset.baseUrl;

  // Trim trailing slashes for clean inspection (keep single trailing slash only for Gemini if desired)
  url = url.replace(/\/+$/, '');

  if (preset.id === 'groq') {
    if (!/\/openai\/v1$/i.test(url) && !/\/v1$/i.test(url)) {
      url = `${url}/openai/v1`;
    }
  } else if (preset.id === 'anthropic') {
    // Strip trailing /v1 or /v1/messages since anthropicAdapter appends /v1/messages
    url = url.replace(/\/v1\/messages$/i, '').replace(/\/v1$/i, '');
  } else if (preset.id === 'ollama') {
    if (!/\/v1$/i.test(url)) {
      url = `${url}/v1`;
    }
  } else if (preset.id === 'lmstudio') {
    if (!/\/v1$/i.test(url)) {
      url = `${url}/v1`;
    }
  } else if (preset.id === 'gemini') {
    if (!/\/openai$/i.test(url) && !/\/v1beta\/openai$/i.test(url) && !/\/v1$/i.test(url)) {
      url = `${url}/v1beta/openai`;
    }
    url = `${url}/`;
  }

  return url;
}

export function isOpenAiReasoningModel(modelId = '') {
  const lower = String(modelId || '').toLowerCase();
  const base = lower.includes('/') ? lower.split('/').pop() : lower;
  return /^(o1|o3|o4|gpt-5)(-|$|\.)/.test(base);
}

export function isReasoningModel(modelId = '') {
  const lower = String(modelId || '').toLowerCase();
  return (
    lower.includes('gpt-oss') ||
    lower.includes('deepseek-r1') ||
    lower.includes('deepseek-reasoner') ||
    lower.includes('qwq') ||
    lower.includes('reasoning') ||
    isOpenAiReasoningModel(lower)
  );
}

export function supportsReasoningEffortParam(providerId = 'groq', modelId = '') {
  const preset = getProviderPreset(providerId);
  if (!preset.supportsReasoningEffort) return false;
  return isReasoningModel(modelId);
}

export function resolveTokenLimitParam(providerId = 'groq', modelId = '') {
  const preset = getProviderPreset(providerId);
  if (preset.tokenLimitParam === 'max_completion_tokens') return 'max_completion_tokens';
  if (preset.tokenLimitParam === 'auto' && isOpenAiReasoningModel(modelId)) {
    return 'max_completion_tokens';
  }
  return 'max_tokens';
}

export function formatModelRef(provider = 'groq', model = '') {
  const p = String(provider || 'groq').trim().toLowerCase();
  const m = String(model || '').trim();
  if (!m) return p;
  return `${p}:${m}`;
}

/**
 * Parses a model reference string (`"provider:model"` or `"model"`) or object (`{ provider, model }`).
 */
export function parseModelRef(ref, defaultProvider = 'groq') {
  if (!ref) {
    return { provider: defaultProvider, model: '' };
  }
  if (typeof ref === 'object') {
    const provider = isValidProviderId(ref.provider) ? String(ref.provider).toLowerCase() : defaultProvider;
    return { provider, model: String(ref.model || '').trim() };
  }
  const str = String(ref).trim();
  const colonIdx = str.indexOf(':');
  if (colonIdx > 0) {
    const maybeProvider = str.slice(0, colonIdx).trim().toLowerCase();
    const rest = str.slice(colonIdx + 1).trim();
    if (isValidProviderId(maybeProvider) && rest) {
      return { provider: maybeProvider, model: rest };
    }
  }
  return { provider: defaultProvider, model: str };
}

export function getPublicProvidersMeta() {
  return PROVIDER_IDS.map((id) => {
    const p = PROVIDER_PRESETS[id];
    return {
      id: p.id,
      label: p.label,
      adapter: p.adapter,
      defaultBaseUrl: p.baseUrl,
      envKey: p.envKey,
      requiresApiKey: p.requiresApiKey,
      isLocal: p.isLocal,
      keyPrefixHint: p.keyPrefixHint,
      consoleUrl: p.consoleUrl,
      supportsPromptCaching: p.supportsPromptCaching,
      supportsReasoningEffort: p.supportsReasoningEffort,
      supportsJsonMode: p.supportsJsonMode,
      defaultModels: { ...p.defaultModels },
      suggestedModels: [...p.suggestedModels]
    };
  });
}
