import fs from 'node:fs/promises';
import path from 'node:path';
import * as lancedb from '@lancedb/lancedb';
import { loadState, saveState, withStateLock } from '../config/stateManager.js';

const TABLE_NAME = 'quillbot_chunks';

export class VectorStore {
  constructor(config = {}, cwd = process.cwd()) {
    this.config = config;
    this.cwd = cwd;
    this.dbPath = path.join(cwd, '.quillbot', 'index');
    this.db = null;
    this.table = null;
    this.vectorDim = config.ollama?.embeddingDimensions || 768;
    this.needsResync = false;
  }

  updateConfig(config = {}) {
    this.config = config;
    if (config.ollama?.embeddingDimensions) {
      this.vectorDim = config.ollama.embeddingDimensions;
    }
  }

  _isCorruptError(err) {
    if (!err) return false;
    const msg = String(err.message || err).toLowerCase();
    return (
      msg.includes('magic number does not match') ||
      msg.includes('invalid format') ||
      msg.includes('corrupted') ||
      msg.includes('manifest.rs') ||
      msg.includes('lanceerror(io)') ||
      (msg.includes('dimension') && (msg.includes('mismatch') || msg.includes('expected'))) ||
      (msg.includes('schema') && msg.includes('mismatch'))
    );
  }

  async repairCorruptedIndex() {
    if (this._isRepairing) return;
    this._isRepairing = true;
    try {
      console.warn('[VectorStore] Corrupted LanceDB index detected (magic number mismatch or incomplete write). Auto-repairing...');
      await this.close();

      // 1. Try standard recursive removal
      try {
        await fs.rm(this.dbPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {}

      // 2. Check if dbPath still exists (e.g. Windows file locking or ACL issues)
      let stillExists = false;
      try {
        await fs.access(this.dbPath);
        stillExists = true;
      } catch {}

      // 3. Fallback: If removal failed, move/rename the corrupted folder out of the way
      if (stillExists) {
        try {
          const corruptBackup = path.join(
            path.dirname(this.dbPath),
            `.corrupted_index_${Date.now()}`
          );
          await fs.rename(this.dbPath, corruptBackup);
        } catch {
          // If rename also fails, attempt to delete contents individually
          try {
            const items = await fs.readdir(this.dbPath);
            for (const item of items) {
              try {
                await fs.rm(path.join(this.dbPath, item), { recursive: true, force: true });
              } catch {}
            }
          } catch {}
        }
      }

      // 4. Ensure fresh dbPath exists
      await fs.mkdir(this.dbPath, { recursive: true });

      // 5. Clear state hashes so all novel workspace files will be re-indexed cleanly
      try {
        await withStateLock(this.cwd, async () => {
          const state = await loadState(this.cwd);
          state.fileHashes = {};
          await saveState(state, this.cwd);
        });
      } catch {}

      // 6. Connect to fresh database
      try {
        this.db = await lancedb.connect(this.dbPath);
        this.table = null;
      } catch {}

      this.needsResync = true;
      console.log('[VectorStore] LanceDB index directory reset. State file hashes cleared for re-indexing.');
    } finally {
      this._isRepairing = false;
    }
  }

  async init() {
    try {
      this.db = await lancedb.connect(this.dbPath);
      const tableNames = await this.db.tableNames();
      if (tableNames.includes(TABLE_NAME)) {
        this.table = await this.db.openTable(TABLE_NAME);
        await this.table.countRows();
      } else {
        this.table = null;
      }
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
      } else {
        throw err;
      }
    }
    return this;
  }

  async close() {
    if (this.table) {
      try {
        if (typeof this.table.close === 'function') {
          await this.table.close();
        }
      } catch {}
      this.table = null;
    }
    if (this.db) {
      try {
        if (typeof this.db.close === 'function') {
          await this.db.close();
        }
      } catch {}
      this.db = null;
    }
  }

  async _ensureTable(initialRows = [], { rebuildFts = true } = {}) {
    if (this.table) return this.table;
    if (!this.db) {
      await this.init();
    }
    if (this.table) return this.table;

    if (!initialRows || initialRows.length === 0) {
      // Create empty/dummy schema row to initialize table
      const dummyDim = this.vectorDim || this.config.ollama?.embeddingDimensions || 768;
      const dummyRow = {
        id: '__schema_init__',
        source_path: '__init__',
        source_type: 'init',
        authority_tier: 0,
        chapter_num: 0,
        section_title: 'init',
        updated_at: Date.now(),
        text: '__init__',
        vector: new Array(dummyDim).fill(0)
      };
      this.table = await this.db.createTable(TABLE_NAME, [dummyRow], { mode: 'overwrite' });
      await this.table.delete("id = '__schema_init__'");
    } else {
      const detectedDim = initialRows[0]?.vector?.length;
      if (detectedDim) this.vectorDim = detectedDim;
      this.table = await this.db.createTable(TABLE_NAME, initialRows, { mode: 'overwrite' });
    }

    if (rebuildFts) {
      await this.rebuildFtsIndex();
    }
    return this.table;
  }

  async rebuildFtsIndex() {
    if (!this.table) return;
    try {
      const rowCount = await this.table.countRows();
      if (rowCount > 0) {
        await this.table.createIndex('text', {
          config: lancedb.Index.fts({ withPosition: true }),
          replace: true
        });
      }
    } catch (err) {
      if (this._isCorruptError(err)) {
        this.wasRepaired = true;
        await this.repairCorruptedIndex();
      }
      // If index already exists or FTS not available, do not crash
    }
  }

  async addChunks(chunksWithVectors = [], { rebuildFts = true } = {}) {
    if (!chunksWithVectors || chunksWithVectors.length === 0) return;

    const incomingDim = chunksWithVectors[0]?.vector?.length;
    if (incomingDim) {
      this.vectorDim = incomingDim;
    }

    const rows = chunksWithVectors.map((c) => ({
      id: c.id,
      source_path: c.source_path,
      source_type: c.source_type,
      authority_tier: Number(c.authority_tier) || 1,
      chapter_num: Number(c.chapter_num) || 0,
      section_title: c.section_title || '',
      updated_at: Date.now(),
      text: c.text,
      vector: Array.from(c.vector)
    }));

    try {
      if (!this.table) {
        await this._ensureTable(rows, { rebuildFts });
      } else {
        await this.table.add(rows);
        if (rebuildFts) {
          await this.rebuildFtsIndex();
        }
      }
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
        await this._ensureTable(rows, { rebuildFts });
      } else {
        throw err;
      }
    }
  }

  async deleteBySourcePath(relativePath) {
    if (!this.table) return;
    const normalized = relativePath.replace(/\\/g, '/');
    try {
      const escaped = normalized.replace(/'/g, "''");
      await this.table.delete(`source_path = '${escaped}'`);
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
      }
    }
  }

  async deleteBySourcePrefix(prefixPath) {
    if (!this.table || !prefixPath) return;
    const normalized = prefixPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    try {
      const escaped = normalized
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "''")
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_');
      await this.table.delete(`source_path LIKE '${escaped}%' ESCAPE '\\'`);
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
      }
    }
  }

  async deleteWhere(sqlCondition) {
    if (!this.table || !sqlCondition) return;
    try {
      await this.table.delete(sqlCondition);
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
      }
    }
  }

  _buildWhereClause({ sourceTypes = null, authorityTiers = null, isPaid = false } = {}) {
    const clauses = [];
    if (Array.isArray(sourceTypes) && sourceTypes.length > 0) {
      const allowedTypes = isPaid
        ? sourceTypes
        : sourceTypes.filter((t) => t !== 'story-bible-reference');
      if (allowedTypes.length > 0) {
        const quoted = allowedTypes.map((t) => `'${String(t).replace(/'/g, "''")}'`).join(', ');
        clauses.push(`source_type IN (${quoted})`);
      } else {
        clauses.push('1 = 0');
      }
    } else if (!isPaid) {
      clauses.push("source_type != 'story-bible-reference'");
    }
    if (Array.isArray(authorityTiers) && authorityTiers.length > 0) {
      const nums = authorityTiers.map((n) => Number(n)).filter((n) => !Number.isNaN(n));
      if (nums.length > 0) {
        clauses.push(`authority_tier IN (${nums.join(', ')})`);
      }
    }
    return clauses.join(' AND ');
  }

  async hybridSearch({
    queryText,
    queryVector,
    vectorTopK = 15,
    bm25TopK = 15,
    rrfK = 60,
    authorityBoosts = { 1: 1.05, 2: 1.10, 3: 0.95 },
    sourceTypes = null,
    authorityTiers = null,
    isPaid = false
  }) {
    if (!this.table) {
      return [];
    }

    try {
      const rowCount = await this.table.countRows();
      if (rowCount === 0) {
        return [];
      }

      const whereClause = this._buildWhereClause({ sourceTypes, authorityTiers, isPaid });

      // 1. Vector Search
      let vectorHits = [];
      if (queryVector && queryVector.length > 0) {
        try {
          let vecQuery = this.table.vectorSearch(queryVector);
          if (whereClause && typeof vecQuery.where === 'function') {
            vecQuery = vecQuery.where(whereClause);
          }
          vectorHits = await vecQuery.limit(vectorTopK).toArray();
        } catch (err) {
          if (this._isCorruptError(err)) throw err;
          vectorHits = [];
        }
      }

      // 2. BM25 Full-Text Search
      let bm25Hits = [];
      if (queryText && queryText.trim()) {
        try {
          // Clean query text for FTS search (preserving Unicode letters and numbers)
          const cleanQuery = queryText.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
          if (cleanQuery) {
            let ftsQuery = this.table.search(cleanQuery, 'fts');
            if (whereClause && typeof ftsQuery.where === 'function') {
              ftsQuery = ftsQuery.where(whereClause);
            }
            bm25Hits = await ftsQuery.limit(bm25TopK).toArray();
          }
        } catch (err) {
          if (this._isCorruptError(err)) throw err;
          bm25Hits = [];
        }
      }

      // 3. Reciprocal Rank Fusion (RRF) with Authority Tier Boosts
      const fusedMap = new Map();

      // Map ranks (1-indexed)
      vectorHits.forEach((hit, idx) => {
        const rank = idx + 1;
        const existing = fusedMap.get(hit.id) || {
          chunk: hit,
          vectorRank: Infinity,
          bm25Rank: Infinity
        };
        existing.vectorRank = rank;
        existing.chunk = hit;
        fusedMap.set(hit.id, existing);
      });

      bm25Hits.forEach((hit, idx) => {
        const rank = idx + 1;
        const existing = fusedMap.get(hit.id) || {
          chunk: hit,
          vectorRank: Infinity,
          bm25Rank: Infinity
        };
        existing.bm25Rank = rank;
        existing.chunk = hit;
        fusedMap.set(hit.id, existing);
      });

      const candidates = [];
      for (const [id, entry] of fusedMap.entries()) {
        const tier = Number(entry.chunk.authority_tier) || 3;
        const tierBoost = authorityBoosts[tier] ?? 1.0;

        const vScore = entry.vectorRank !== Infinity ? 1 / (rrfK + entry.vectorRank) : 0;
        const bScore = entry.bm25Rank !== Infinity ? 1 / (rrfK + entry.bm25Rank) : 0;
        const rrfScore = tierBoost * (vScore + bScore);

        candidates.push({
          ...entry.chunk,
          rrfScore,
          vectorRank: entry.vectorRank,
          bm25Rank: entry.bm25Rank
        });
      }

      // Sort descending by RRF score
      candidates.sort((a, b) => b.rrfScore - a.rrfScore);

      let filtered = candidates;
      if (!isPaid) {
        filtered = filtered.filter((c) => (
          c.source_type !== 'story-bible-reference' &&
          !String(c.source_path || '').replace(/\\/g, '/').startsWith('story-bible/references/')
        ));
      }

      if ((Array.isArray(sourceTypes) && sourceTypes.length > 0) || (Array.isArray(authorityTiers) && authorityTiers.length > 0)) {
        return filtered.filter((c) => {
          const matchType = !sourceTypes?.length || sourceTypes.includes(c.source_type);
          const matchTier = !authorityTiers?.length || authorityTiers.includes(Number(c.authority_tier));
          return matchType && matchTier;
        });
      }

      return filtered;
    } catch (err) {
      if (this._isCorruptError(err)) {
        await this.repairCorruptedIndex();
        return [];
      }
      throw err;
    }
  }
}
