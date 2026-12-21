import { AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers';

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

export class CrossEncoderReranker {
  constructor(config = {}) {
    this.modelId = config.rag?.rerankerModel || 'Xenova/ms-marco-MiniLM-L-6-v2';
    this.topK = config.rag?.rerankTopK || 5;
    this.batchSize = config.rag?.rerankerBatchSize || 8;
    this.tokenizer = null;
    this.model = null;
    this.loadingPromise = null;
    this._loadedFromTransformers = false;
  }

  updateConfig(config = {}) {
    const nextModelId = config.rag?.rerankerModel || this.modelId;
    if (nextModelId !== this.modelId) {
      this.modelId = nextModelId;
      this.tokenizer = null;
      this.model = null;
      this._loadedFromTransformers = false;
    }
    this.topK = config.rag?.rerankTopK || this.topK;
    this.batchSize = config.rag?.rerankerBatchSize || this.batchSize;
  }

  async _createPipeline() {
    const tokenizer = await AutoTokenizer.from_pretrained(this.modelId);
    const model = await AutoModelForSequenceClassification.from_pretrained(this.modelId);
    return { tokenizer, model };
  }

  async _load() {
    if (this.tokenizer && this.model) return;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      const { tokenizer, model } = await this._createPipeline();
      this.tokenizer = tokenizer;
      this.model = model;
      this._loadedFromTransformers = true;
    })();

    try {
      await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  async rerank({
    queryText,
    candidates = [],
    topK = this.topK,
    authorityBoosts = null,
    minScore = 0
  }) {
    if (!candidates || candidates.length === 0) return [];
    if (!queryText || !queryText.trim()) {
      return candidates.slice(0, topK);
    }

    try {
      await this._load();

      // Rerank top fused candidates (up to 20)
      const subset = candidates.slice(0, 20);
      const scored = [];
      const prepared = subset.map((item) => {
        const rawText = item.raw_text || item.text || '';
        const docText = rawText.replace(/^\[File:[^\]]+\]\s*\r?\n?/, '');
        return { item, docText: docText.slice(0, 1500) };
      });

      const scoreAndPush = (item, rawLogit) => {
        const normScore = sigmoid(rawLogit);
        const tier = Number(item.authority_tier) || 3;
        let tierBonus = tier === 2 ? 0.02 : (tier === 1 ? 0.01 : 0.0);
        if (authorityBoosts && typeof authorityBoosts === 'object' && Number.isFinite(Number(authorityBoosts[tier]))) {
          tierBonus = Number(authorityBoosts[tier]);
        }
        const finalScore = normScore + tierBonus;
        scored.push({
          ...item,
          normScore,
          rerankScore: finalScore,
          rawLogit
        });
      };

      if (this._loadedFromTransformers && prepared.length > 1 && this.batchSize > 1) {
        for (let i = 0; i < prepared.length; i += this.batchSize) {
          const batch = prepared.slice(i, i + this.batchSize);
          const queries = batch.map(() => queryText);
          const pairs = batch.map((b) => b.docText);
          const inputs = await this.tokenizer(queries, {
            text_pair: pairs,
            padding: true,
            truncation: true
          });
          const output = await this.model(inputs);
          const logitsData = output.logits?.data || [];
          const stride = output.logits?.dims?.[1] || 1;
          for (let j = 0; j < batch.length; j++) {
            scoreAndPush(batch[j].item, logitsData[j * stride] ?? 0);
          }
        }
      } else {
        for (const { item, docText } of prepared) {
          const inputs = await this.tokenizer(queryText, {
            text_pair: docText,
            padding: true,
            truncation: true
          });
          const output = await this.model(inputs);
          scoreAndPush(item, output.logits?.data?.[0] ?? 0);
        }
      }

      scored.sort((a, b) => b.rerankScore - a.rerankScore);
      const filtered = minScore > 0 ? scored.filter((s) => s.normScore >= minScore) : scored;
      return filtered.slice(0, topK);
    } catch (err) {
      if (!this._warnedFallback) {
        this._warnedFallback = true;
        console.warn(`[reranker] Falling back to RRF order: ${err?.message || err}`);
      }
      // Fallback: if reranking fails, return topK candidates from RRF order
      return candidates.slice(0, topK);
    }
  }
}
