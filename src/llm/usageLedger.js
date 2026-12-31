import fs from 'node:fs/promises';
import path from 'node:path';

const LEDGER_REL = path.join('.quillbot', 'usage-ledger.json');
const MAX_RECENT_ENTRIES = 500;
const ledgerLocks = new Map();

export function getLocalDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function withLedgerLock(cwd, fn) {
  const key = path.resolve(cwd);
  const prev = ledgerLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  ledgerLocks.set(key, next);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (ledgerLocks.get(key) === next) {
      ledgerLocks.delete(key);
    }
  }
}

function emptyBucket() {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unknownCostRequests: 0
  };
}

function addToBucket(bucket, entry) {
  bucket.requests += 1;
  bucket.promptTokens += Number(entry.promptTokens) || 0;
  bucket.completionTokens += Number(entry.completionTokens) || 0;
  bucket.cachedInputTokens += Number(entry.cachedInputTokens) || 0;
  bucket.cacheWriteTokens += Number(entry.cacheWriteTokens) || 0;
  bucket.reasoningTokens += Number(entry.reasoningTokens) || 0;
  bucket.totalTokens += Number(entry.totalTokens) || 0;
  if (Number.isFinite(entry.costUsd)) {
    bucket.costUsd = Math.round((bucket.costUsd + entry.costUsd) * 1_000_000) / 1_000_000;
  } else {
    bucket.unknownCostRequests += 1;
  }
}

function emptyLedger() {
  return {
    version: 1,
    migratedFromState: false,
    totals: emptyBucket(),
    daily: {},
    byProvider: {},
    byModel: {},
    byWorkflow: {},
    recent: []
  };
}

export class UsageLedger {
  constructor(cwd = process.cwd()) {
    this.cwd = cwd;
    this.session = emptyBucket();
    this.sessionByModel = {};
    this.sessionStartedAt = new Date().toISOString();
    this._cache = null;
  }

  setCwd(cwd) {
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      this._cache = null;
    }
  }

  getLedgerPath(cwd = this.cwd) {
    return path.join(cwd, LEDGER_REL);
  }

  async _load(cwd = this.cwd) {
    const filePath = this.getLedgerPath(cwd);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...emptyLedger(),
        ...parsed,
        totals: { ...emptyBucket(), ...(parsed?.totals || {}) },
        daily: parsed?.daily && typeof parsed.daily === 'object' ? parsed.daily : {},
        byProvider: parsed?.byProvider && typeof parsed.byProvider === 'object' ? parsed.byProvider : {},
        byModel: parsed?.byModel && typeof parsed.byModel === 'object' ? parsed.byModel : {},
        byWorkflow: parsed?.byWorkflow && typeof parsed.byWorkflow === 'object' ? parsed.byWorkflow : {},
        recent: Array.isArray(parsed?.recent) ? parsed.recent : []
      };
    } catch {
      const ledger = emptyLedger();
      // One-time best-effort migration of legacy state.json.dailyUsage tokens
      try {
        const statePath = path.join(cwd, '.quillbot', 'state.json');
        const stateRaw = await fs.readFile(statePath, 'utf8');
        const state = JSON.parse(stateRaw);
        const dailyUsage = state?.dailyUsage || {};
        for (const [dayKey, modelsObj] of Object.entries(dailyUsage)) {
          if (!modelsObj || typeof modelsObj !== 'object') continue;
          if (!ledger.daily[dayKey]) ledger.daily[dayKey] = emptyBucket();
          for (const [modelName, stats] of Object.entries(modelsObj)) {
            const tokens = Number(stats?.tokens) || 0;
            const requests = Number(stats?.requests) || 0;
            if (tokens <= 0 && requests <= 0) continue;
            ledger.daily[dayKey].requests += requests;
            ledger.daily[dayKey].totalTokens += tokens;
            ledger.daily[dayKey].unknownCostRequests += requests;
            ledger.totals.requests += requests;
            ledger.totals.totalTokens += tokens;
            ledger.totals.unknownCostRequests += requests;
            const mKey = modelName.includes(':') ? modelName : `groq:${modelName}`;
            if (!ledger.byModel[mKey]) ledger.byModel[mKey] = emptyBucket();
            ledger.byModel[mKey].requests += requests;
            ledger.byModel[mKey].totalTokens += tokens;
            ledger.byModel[mKey].unknownCostRequests += requests;
          }
        }
        ledger.migratedFromState = true;
      } catch {
        // No legacy state file
      }
      return ledger;
    }
  }

  async _save(ledger, cwd = this.cwd) {
    const filePath = this.getLedgerPath(cwd);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(ledger, null, 2);
    try {
      await fs.writeFile(tmp, serialized, 'utf8');
      await fs.rename(tmp, filePath);
    } catch {
      try { await fs.unlink(tmp); } catch {}
      await fs.writeFile(filePath, serialized, 'utf8');
    }
  }

  resetSession() {
    this.session = emptyBucket();
    this.sessionByModel = {};
    this.sessionStartedAt = new Date().toISOString();
    return this.session;
  }

  async recordUsage({
    providerId = 'groq',
    modelId = '',
    workflow = 'chatCompletion',
    usage = {},
    costUsd = null,
    costSource = 'unknown',
    usedFallback = false,
    cwd = this.cwd
  } = {}) {
    const promptTokens = Math.max(0, Number(usage?.promptTokens ?? usage?.prompt_tokens ?? 0));
    const completionTokens = Math.max(0, Number(usage?.completionTokens ?? usage?.completion_tokens ?? 0));
    const cachedInputTokens = Math.max(0, Number(usage?.cachedInputTokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0));
    const cacheWriteTokens = Math.max(0, Number(usage?.cacheWriteTokens ?? usage?.prompt_tokens_details?.cache_write_tokens ?? 0));
    const reasoningTokens = Math.max(0, Number(usage?.reasoningTokens ?? usage?.completion_tokens_details?.reasoning_tokens ?? 0));
    const rawTotal = Number(usage?.totalTokens ?? usage?.total_tokens ?? 0);
    const totalTokens = rawTotal > 0 ? rawTotal : (promptTokens + completionTokens);

    const entry = {
      timestamp: new Date().toISOString(),
      provider: String(providerId || 'groq').toLowerCase(),
      model: String(modelId || '').trim(),
      workflow: String(workflow || 'chatCompletion'),
      promptTokens,
      completionTokens,
      cachedInputTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      costUsd: Number.isFinite(costUsd) ? Math.round(costUsd * 1_000_000) / 1_000_000 : null,
      costSource: String(costSource || 'unknown'),
      usedFallback: Boolean(usedFallback)
    };

    const modelKey = `${entry.provider}:${entry.model}`;
    addToBucket(this.session, entry);
    if (!this.sessionByModel[modelKey]) this.sessionByModel[modelKey] = emptyBucket();
    addToBucket(this.sessionByModel[modelKey], entry);

    const updated = await withLedgerLock(cwd, async () => {
      const ledger = await this._load(cwd);
      const today = getLocalDateString();

      addToBucket(ledger.totals, entry);
      if (!ledger.daily[today]) ledger.daily[today] = emptyBucket();
      addToBucket(ledger.daily[today], entry);

      if (!ledger.byProvider[entry.provider]) ledger.byProvider[entry.provider] = emptyBucket();
      addToBucket(ledger.byProvider[entry.provider], entry);

      if (!ledger.byModel[modelKey]) ledger.byModel[modelKey] = emptyBucket();
      addToBucket(ledger.byModel[modelKey], entry);

      if (!ledger.byWorkflow[entry.workflow]) ledger.byWorkflow[entry.workflow] = emptyBucket();
      addToBucket(ledger.byWorkflow[entry.workflow], entry);

      ledger.recent.push(entry);
      if (ledger.recent.length > MAX_RECENT_ENTRIES) {
        ledger.recent = ledger.recent.slice(-MAX_RECENT_ENTRIES);
      }

      // Prune daily buckets older than 90 days
      const dayKeys = Object.keys(ledger.daily).sort();
      if (dayKeys.length > 90) {
        for (const oldKey of dayKeys.slice(0, dayKeys.length - 90)) {
          delete ledger.daily[oldKey];
        }
      }

      await this._save(ledger, cwd);
      this._cache = ledger;
      return ledger;
    });

    return { entry, ledger: updated };
  }

  evaluateBudgetWarning(summary, config = {}) {
    const threshold = Number(config?.budget?.warningThresholdUsd);
    if (!Number.isFinite(threshold) || threshold <= 0) return null;
    const scope = ['session', 'daily', 'project'].includes(config?.budget?.warningScope)
      ? config.budget.warningScope
      : 'daily';
    const spentUsd = scope === 'session'
      ? summary.session.costUsd
      : (scope === 'project' ? summary.totals.costUsd : summary.today.costUsd);
    if (spentUsd >= threshold) {
      return {
        scope,
        spentUsd,
        thresholdUsd: threshold
      };
    }
    return null;
  }

  async getSummary(config = {}, cwd = this.cwd) {
    const ledger = await this._load(cwd);
    const todayKey = getLocalDateString();
    const today = ledger.daily[todayKey] || emptyBucket();
    const summary = {
      sessionStartedAt: this.sessionStartedAt,
      session: { ...this.session },
      todayKey,
      today: { ...today },
      totals: { ...ledger.totals },
      byProvider: ledger.byProvider,
      byModel: ledger.byModel,
      byWorkflow: ledger.byWorkflow,
      recent: ledger.recent.slice(-500).reverse(),
      budgetWarning: null
    };
    summary.budgetWarning = this.evaluateBudgetWarning(summary, config);
    return summary;
  }
}

export const defaultUsageLedger = new UsageLedger();
