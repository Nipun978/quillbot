export const TIER_SIMULATION_MODES = ['off', 'free', 'paid'];

export function getTierSimulationMode(config = {}) {
  const raw = String(config?.tierSimulation || 'off').trim().toLowerCase();
  return TIER_SIMULATION_MODES.includes(raw) ? raw : 'off';
}

/**
 * Single source of truth for tier gating, reference indexing, cooldowns, and reasoning limits.
 *
 * - 'off' (default): Unrestricted BYOK — no artificial quotas, 0s cooldown, all references indexed,
 *   high reasoning allowed where supported by the model.
 * - 'free': Simulates Groq/free-tier constraints (45s default cooldown, references gated,
 *   reasoning clamped to medium except clarifying Qs, TPM/TPD/RPD quota bars active).
 * - 'paid': Simulates paid/developer tier (0s skippable cooldown, all references indexed,
 *   high reasoning allowed, uncapped badge).
 */
export function getEffectiveTierPolicy(config = {}) {
  const sim = getTierSimulationMode(config);
  if (sim === 'free') {
    return {
      mode: 'free',
      isSimulated: true,
      isRestricted: true,
      isPaid: false,
      allowReferences: false,
      allowHighReasoning: false,
      enforceCooldown: true,
      enforceQuotaLimits: true,
      label: 'Test: Free User'
    };
  }
  if (sim === 'paid') {
    return {
      mode: 'paid',
      isSimulated: true,
      isRestricted: false,
      isPaid: true,
      allowReferences: true,
      allowHighReasoning: true,
      enforceCooldown: false,
      enforceQuotaLimits: false,
      label: 'Test: Paid User'
    };
  }
  return {
    mode: 'off',
    isSimulated: false,
    isRestricted: false,
    isPaid: true,
    allowReferences: true,
    allowHighReasoning: true,
    enforceCooldown: false,
    enforceQuotaLimits: false,
    label: 'Off (BYOK)'
  };
}

/**
 * Returns whether the effective config behaves as unrestricted/paid.
 * When `tierSimulation` is explicitly `'free'`, returns `false`.
 * When `tierSimulation` is `'off'` (default) or `'paid'`, returns `true`.
 * Only falls back to `quotaManager.isPaidTier()` / legacy `apiTier` when `config` explicitly has
 * no `tierSimulation` field AND `config.apiTier === 'free'` is passed by legacy unit tests.
 */
export function isPaidTier(config = {}, quotaManager = null) {
  if (config && Object.prototype.hasOwnProperty.call(config, 'tierSimulation') && config.tierSimulation !== undefined && config.tierSimulation !== '') {
    return getEffectiveTierPolicy(config).isPaid;
  }
  if (quotaManager && typeof quotaManager.isPaidTier === 'function') {
    return Boolean(quotaManager.isPaidTier());
  }
  if (config && typeof config.apiTier === 'string' && config.apiTier.trim()) {
    const t = config.apiTier.trim().toLowerCase();
    return t === 'paid' || t === 'developer';
  }
  return getEffectiveTierPolicy(config).isPaid;
}
