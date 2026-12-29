import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  formatEntityTag,
  formatFileTag,
  extractInlineTags,
  stripInlineTagSyntax,
  buildStoryBibleGraph,
  buildOneHopKnowledgeGraphXml,
  buildLinkAddPatch,
  buildLinkRemovePatch
} from '../src/parsers/tagParser.js';
import { validateBiblePatch, applySelectedPatches } from '../src/parsers/biblePatcher.js';
import {
  scanBibleRippleCandidates,
  proposeBibleFilePatches,
  applyBibleRippleFile
} from '../src/workflows/bible/ripple.js';
import { runPlanCritic } from '../src/workflows/plan/critic.js';
import { runContinuityCritic } from '../src/workflows/write/critic.js';
import {
  saveCondensedBeatPlan,
  saveCondensedBeatProse,
  updateStorySoFar,
  extractFactsOnlyFromCondensed
} from '../src/config/condensedManager.js';
import { createIdeServer } from '../src/server/server.js';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';

async function makeTempDir(prefix = 'qb-v35-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeHttpRequest(server, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data || '{}'), text: data });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('v35: Inline @/# tags, Story Bible Graph, Delete Ripple & red/green diffs', () => {
  let tmpDirs = [];

  beforeEach(() => { tmpDirs = []; });
  afterEach(async () => {
    for (const d of tmpDirs) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('1. tagParser builds deterministic graph from inline @tags and manages inline relation patches', () => {
    const charsMd = `# Characters

## Young Man (Protagonist)
- **Role:** Passenger aboard @[Night Train].
- **Relationships:** Travels with @[Elderly Passenger (Old Man)]; mourns @[Deceased Wife]; haunted by @[Missing Ghost].

## Elderly Passenger (Old Man)
- **Role:** Tells stories to @[Young Man (Protagonist)].

## Deceased Wife
- **Role:** Remembered fondly.
`;

    const locsMd = `# Locations

## Night Train
- **Layout:** Sleeper compartments.
`;

    assert.equal(formatEntityTag('Varun'), '@Varun');
    assert.equal(formatEntityTag('Young Man (Protagonist)'), '@[Young Man (Protagonist)]');
    assert.equal(formatFileTag('story-bible/characters.md', '', 12), '@story-bible/characters.md#12');
    assert.equal(stripInlineTagSyntax('@[Night Train] and @Varun'), 'Night Train and Varun');

    const extracted = extractInlineTags('@Varun rode @[Night Train] (ref @story-bible/locations.md#4).');
    assert.equal(extracted.length, 3);

    const graph = buildStoryBibleGraph([
      { filePath: 'story-bible/characters.md', content: charsMd },
      { filePath: 'story-bible/locations.md', content: locsMd }
    ]);

    assert.equal(graph.nodes.length, 4);
    assert.ok(graph.edges.some((e) => e.source === 'char-young-man' && e.target === 'char-elderly-passenger' && e.sourceKind === 'explicit'));
    assert.ok(graph.edges.some((e) => e.source === 'char-young-man' && e.target === 'char-deceased-wife' && e.sourceKind === 'explicit'));
    assert.ok(graph.edges.some((e) => e.source === 'char-young-man' && e.target === 'loc-night-train'));
    assert.equal(graph.unresolvedLinks.length, 1);
    assert.equal(graph.unresolvedLinks[0].rawTarget, '@[Missing Ghost]');

    const xml = buildOneHopKnowledgeGraphXml(graph, ['Young Man']);
    assert.ok(xml.includes('<entity_knowledge_graph>'));
    assert.ok(xml.includes('@[Elderly Passenger (Old Man)]'));
    assert.ok(!xml.includes('[['));

    // Deterministic 0-token inline @tag link patch builders
    const addPatch = buildLinkAddPatch(locsMd, {
      sourceHeading: 'Night Train',
      targetName: 'Young Man (Protagonist)',
      relation: 'carries'
    });
    const addedRes = applySelectedPatches(locsMd, [{ id: 'a1', ...addPatch }], ['a1']);
    assert.equal(addedRes.changed, true);
    assert.ok(addedRes.nextContent.includes('@[Night Train] carries @[Young Man (Protagonist)].'));

    const rmPatch = buildLinkRemovePatch(addedRes.nextContent, {
      sourceHeading: 'Night Train',
      targetName: 'Young Man (Protagonist)',
      relation: 'carries'
    });
    assert.ok(rmPatch);
    const removedRes = applySelectedPatches(addedRes.nextContent, [{ id: 'r1', ...rmPatch }], ['r1']);
    assert.equal(removedRes.changed, true);
    assert.ok(!removedRes.nextContent.includes('carries @[Young Man (Protagonist)]'));
  });

  it('2. biblePatcher remove_line removes exact anchor cleanly and preserves CRLF', () => {
    const content = '# Characters\r\n\r\n## Young Man\r\n- **Relationships:**\r\n  - @[Young Man] talks to @[Old Man].\r\n  - @[Young Man] rides @[Night Train].\r\n';
    const check = validateBiblePatch(content, {
      targetHeading: 'Young Man',
      operation: 'remove_line',
      before: '  - @[Young Man] talks to @[Old Man].',
      after: ''
    });
    assert.equal(check.valid, true);
    const applied = applySelectedPatches(
      content,
      [{ id: 'd1', targetHeading: 'Young Man', operation: 'remove_line', before: '  - @[Young Man] talks to @[Old Man].', after: '' }],
      ['d1']
    );
    assert.equal(applied.changed, true);
    assert.ok(applied.nextContent.includes('\r\n'));
    assert.ok(!applied.nextContent.includes('Old Man'));
    assert.ok(applied.nextContent.includes('Night Train'));
  });

  it('3. delete ripple removes dangling inline @tag sub-bullets and legacy [[...]] links with read-only chapterWarnings', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      `# Characters

## Young Man
- **Relationships:**
  - @[Young Man] travels with @[Elderly Passenger].
  - @[Young Man] mourns @[Deceased Wife].
- **Role:** Protagonist.
`,
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'plan.md'),
      '### Beat 1: Arrival\n- **Characters:** @[Young Man], @[Elderly Passenger]\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
      '<!-- BEAT 1 -->\nThe Elderly Passenger tapped his cane.\n',
      'utf8'
    );

    const scan = await scanBibleRippleCandidates({
      cwd,
      config: { apiTier: 'paid' },
      mode: 'delete',
      kind: 'characters',
      entityName: 'Elderly Passenger',
      deletedAliases: ['Old Man']
    });
    assert.ok(scan.candidates.some((c) => c.filePath === 'story-bible/characters.md'));
    assert.equal(scan.chapterWarnings.length, 2);
    assert.ok(scan.chapterWarnings.some((w) => w.filePath === 'project/chapter-01/plan.md' && w.beatNums.includes(1)));
    assert.ok(scan.chapterWarnings.some((w) => w.filePath === 'project/chapter-01/chapter.md'));

    const proposal = await proposeBibleFilePatches({
      cwd,
      config: { apiTier: 'paid' },
      groqClient: {
        resolveModel: () => 'openai/gpt-oss-20b',
        quotaManager: { isPaidTier: () => true, recordGenerationEnd: () => {} },
        jsonCompletion: async () => ({ patches: [] })
      },
      mode: 'delete',
      triggerKind: 'characters',
      triggerName: 'Elderly Passenger',
      deletedAliases: ['Old Man'],
      targetFilePath: 'story-bible/characters.md',
      matchedSections: ['Young Man']
    });
    assert.equal(proposal.validPatches.length, 1);
    assert.equal(proposal.validPatches[0].operation, 'remove_line');

    const applyRes = await applyBibleRippleFile({
      cwd,
      mode: 'delete',
      targetFilePath: 'story-bible/characters.md',
      expectedMtimeMs: proposal.mtimeMs,
      patches: proposal.validPatches,
      selectedPatchIds: [proposal.validPatches[0].id],
      triggerKind: 'characters',
      triggerName: 'Elderly Passenger',
      performSync: async () => {}
    });
    assert.equal(applyRes.changed, true);
    assert.equal(applyRes.newEntities.length, 0);
    const updated = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    assert.ok(!updated.includes('Elderly Passenger'));
    assert.ok(updated.includes('Deceased Wife'));
  });

  it('4. Plan Critic resolves inline @tags & aliases, Write Critic flags leaked @tags and [[...]]', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '## Young Man (Protagonist)\n- **Role:** Also known as The Boy.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'locations.md'),
      '## Night Train\n- **Layout:** Midnight sleeper express.\n',
      'utf8'
    );

    const planRes = await runPlanCritic({
      beatPlanMarkdown: `### Beat 1: Boarding\n- **Characters:** @[Young Man (Protagonist)], @[Mystery Guard]\n- **Setting:** @[Night Train], @[Broken Depot]\n- **Beat Outline:**\n1. @[Young Man (Protagonist)] steps aboard.\n`,
      cwd,
      groqClient: null,
      config: { generation: { enablePlanCritic: false } }
    });

    assert.equal(planRes.missingEntities.some((e) => e.name.includes('Young Man')), false);
    assert.equal(planRes.missingEntities.some((e) => e.name.includes('Night Train')), false);
    assert.ok(planRes.missingEntities.some((e) => e.kind === 'characters' && e.name === 'Mystery Guard'));
    assert.ok(planRes.missingEntities.some((e) => e.kind === 'locations' && e.name === 'Broken Depot'));

    const writeRes = await runContinuityCritic({
      beatProse: 'The @[Young Man] sat quietly near the window of @NightTrain.',
      beat: { num: 1, title: 'Boarding' },
      groqClient: {
        jsonCompletion: async () => ({
          checklist: { planFollowed: true, authorVisionMet: true, instructionsFollowed: true, grammarCorrect: true },
          passed: true,
          severity: 'none',
          issues: []
        })
      },
      config: { apiTier: 'paid' }
    });
    assert.equal(writeRes.passed, false);
    assert.equal(writeRes.severity, 'major');
    assert.ok(writeRes.issues.some((i) => i.type === 'raw_dialogue_tags_leaked' && i.quote.includes('@[Young Man]')));
  });

  it('5. condensedManager writes clean files with NO - **OKF:** metadata headers', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await saveCondensedBeatPlan({
      chapterNum: 1,
      beatNum: 2,
      beatTitle: 'The Sleeper Car',
      planText: '### Beat 2: The Sleeper Car\n- **Beat Outline:**\n1. @[Young Man] enters compartment 4.',
      groqClient: null,
      cwd
    });
    const chSoFarPlan = await fs.readFile(path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'), 'utf8');
    assert.ok(!chSoFarPlan.includes('**OKF:**'));
    assert.ok(!extractFactsOnlyFromCondensed(chSoFarPlan).includes('**OKF:**'));

    await saveCondensedBeatProse({
      chapterNum: 1,
      beatNum: 2,
      beatTitle: 'The Sleeper Car',
      proseText: 'He slid open the brass door and sat beside the cold window.',
      groqClient: null,
      cwd
    });
    const chSoFarProse = await fs.readFile(path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'), 'utf8');
    assert.ok(!chSoFarProse.includes('**OKF:**'));

    await updateStorySoFar({
      chapterNum: 1,
      chapterTitle: 'Departure',
      summaryText: 'Young Man boards the Night Train.',
      groqClient: null,
      cwd
    });
    const ssf = await fs.readFile(path.join(cwd, '.condensed', 'story-so-far.md'), 'utf8');
    assert.ok(!ssf.includes('**OKF:**'));
    assert.ok(ssf.includes('## Chapter 1: Departure'));
  });

  it('6. Server API exposes /api/bible/graph, layout, inline @tag link preview/apply, and DELETE lineRange return', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Young Man\n- **Role:** Protagonist.\n\n## Old Man\n- **Role:** Mentor.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'locations.md'),
      '# Locations\n\n## Night Train\n- **Layout:** Sleeper car.\n',
      'utf8'
    );

    const cfg = getDefaultConfig();
    cfg.apiTier = 'paid';
    cfg.groqApiKey = 'gsk_test';
    await saveConfig(cfg, cwd);

    const { server, close } = await createIdeServer({
      cwd,
      port: 0,
      groqClient: null,
      vectorStore: null,
      embedder: null,
      reranker: null
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const gRes = await makeHttpRequest(server, 'GET', '/api/bible/graph');
      assert.equal(gRes.status, 200);
      assert.equal(gRes.json.nodes.length, 3);

      const layoutRes = await makeHttpRequest(server, 'PUT', '/api/bible/graph/layout', {
        nodes: { 'char-young-man': { x: 120, y: 80 } }
      });
      assert.equal(layoutRes.status, 200);
      assert.deepEqual(layoutRes.json.layout.nodes['char-young-man'], { x: 120, y: 80 });

      const linkPreview = await makeHttpRequest(server, 'POST', '/api/bible/graph/link', {
        sourceFilePath: 'story-bible/characters.md',
        sourceHeading: 'Young Man',
        targetName: 'Night Train',
        relation: 'boards',
        mode: 'add',
        apply: false
      });
      assert.equal(linkPreview.status, 200);
      assert.ok(linkPreview.json.patch.after.includes('@[Young Man] boards @[Night Train].'));

      const linkApply = await makeHttpRequest(server, 'POST', '/api/bible/graph/link', {
        sourceFilePath: 'story-bible/characters.md',
        sourceHeading: 'Young Man',
        targetName: 'Night Train',
        relation: 'boards',
        mode: 'add',
        apply: true
      });
      assert.equal(linkApply.status, 200);
      assert.equal(linkApply.json.applied.changed, true);
      assert.ok(linkApply.json.graph.edges.some((e) => e.relation === 'boards'));

      const delRes = await makeHttpRequest(server, 'DELETE', '/api/bible/entity?kind=characters&name=Young%20Man');
      assert.equal(delRes.status, 200);
      assert.ok(delRes.json.deletedLineRange);
      assert.equal(delRes.json.deletedLineRange.startLine, 3);
      assert.ok(delRes.json.deletedContent.includes('Young Man'));
    } finally {
      await close();
    }
  });
});
