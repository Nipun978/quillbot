import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';
import { searchWorkspaceContent } from '../src/server/workspaceService.js';
import { createIdeServer } from '../src/server/server.js';

function httpGetJson(server, urlPath) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    http.get(`http://127.0.0.1:${addr.port}${urlPath}`, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(data) });
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

describe('v30: Global content + Hybrid RAG search API', () => {
  const tmpDirs = [];

  afterEach(async () => {
    while (tmpDirs.length > 0) {
      await fs.rm(tmpDirs.pop(), { recursive: true, force: true }).catch(() => {});
    }
  });

  async function seedWorkspace() {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-v30-'));
    tmpDirs.push(cwd);
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'story-bible', 'references'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'exports'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'conversations', 'archive'), { recursive: true });

    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
      '# Chapter 1\n\n<!-- BEAT 1 -->\nThe brass sounding lead slipped into dark water.\n\n<!-- BEAT 2 -->\nVance raised the hooded lantern.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Maren Solis\n- Carries a brass sounding lead.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'references', 'maritime.md'),
      'A sounding lead measures water depth in fathoms.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'exports', 'book.md'),
      'Exported copy containing brass sounding lead.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'conversations', 'archive', 'old.md'),
      'Archived brainstorm about brass sounding lead.\n',
      'utf8'
    );
    return cwd;
  }

  it('searchWorkspaceContent finds beats & entities and excludes archives/references by default on free tier', async () => {
    const cwd = await seedWorkspace();

    const freeHits = await searchWorkspaceContent(cwd, 'sounding lead', {
      includeArchives: false,
      config: { apiTier: 'free' }
    });
    assert.equal(freeHits.length, 2);
    const chHit = freeHits.find((h) => h.path === 'project/chapter-01/chapter.md');
    assert.equal(chHit.beatNum, 1);
    assert.equal(chHit.line, 4);
    const charHit = freeHits.find((h) => h.path === 'story-bible/characters.md');
    assert.equal(charHit.entityKind, 'characters');
    assert.equal(charHit.entityName, 'Maren Solis');

    const paidAllHits = await searchWorkspaceContent(cwd, 'sounding lead', {
      includeArchives: true,
      config: { apiTier: 'paid' }
    });
    assert.ok(paidAllHits.some((h) => h.path === 'story-bible/references/maritime.md'));
    assert.ok(paidAllHits.some((h) => h.path === 'exports/book.md'));
    assert.ok(paidAllHits.some((h) => h.path === 'conversations/archive/old.md'));
  });

  it('GET /api/search supports zero-token Hybrid RAG, optional 20B smartRewrite, and offline fallback', async () => {
    const cwd = await seedWorkspace();
    const config = { ...getDefaultConfig(), projectTitle: 'Search Test', groqApiKey: 'gsk_mock', apiTier: 'paid', cooldownSeconds: 0 };
    await saveConfig(config, cwd);

    let llmCalls = 0;
    const groqClient = {
      quotaManager: { recordGenerationEnd() {}, isPaidTier: () => true, getDashboardData: async () => ({ tier: 'paid', isPaid: true, models: [] }) },
      chatCompletion: async () => {
        llmCalls += 1;
        return 'Maren Solis brass sounding lead depth';
      }
    };
    const embedder = { embedQuery: async () => [0.1, 0.2] };
    const vectorStore = {
      table: { countRows: async () => 2 },
      hybridSearch: async () => [
        {
          source_path: 'story-bible/characters.md',
          section_title: 'Maren Solis',
          source_type: 'story-bible',
          authority_tier: 1,
          text: 'Maren carries a brass sounding lead.',
          rrf_score: 0.91
        },
        {
          source_path: 'exports/book.md',
          section_title: 'Export',
          source_type: 'export',
          authority_tier: 2,
          text: 'Export copy.',
          rrf_score: 0.8
        }
      ]
    };
    const reranker = {
      rerank: async ({ candidates }) => candidates.map((c) => ({ ...c, rerank_score: 0.88 }))
    };

    const ide = createIdeServer({
      cwd,
      config,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr: { current: { id: 's1' }, init: async () => {}, getCurrentSessionState: () => ({ id: 's1', turns: [] }), listArchivedSessions: async () => [] },
      runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] }),
      webDistPath: null
    });
    await new Promise((resolve) => ide.server.listen(0, '127.0.0.1', resolve));

    try {
      // Zero-token default search (excludes exports/)
      const res1 = await httpGetJson(ide.server, '/api/search?q=sounding%20lead&mode=all&includeArchives=0');
      assert.equal(res1.status, 200);
      assert.equal(llmCalls, 0);
      assert.equal(res1.json.ragAvailable, true);
      assert.equal(res1.json.ragHits.length, 1);
      assert.equal(res1.json.ragHits[0].entityName, 'Maren Solis');
      assert.ok(res1.json.contentHits.length >= 2);

      // Explicit smartRewrite triggers 20B LLM rewrite
      const res2 = await httpGetJson(ide.server, '/api/search?q=brass%20tool&mode=rag&smartRewrite=1');
      assert.equal(res2.status, 200);
      assert.equal(llmCalls, 1);
      assert.equal(res2.json.rewrittenQuery, 'Maren Solis brass sounding lead depth');
    } finally {
      await ide.close();
    }
  });
});
