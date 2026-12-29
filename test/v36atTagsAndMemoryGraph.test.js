import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  extractInlineTags,
  buildEntityTagIndex,
  buildStoryBibleGraph,
  buildDeterministicAtTagMigrationPatches,
  normalizeAndAutoTagText,
  expandTagReferencesForRag,
  detectLeakedTagsInProse
} from '../src/parsers/tagParser.js';
import { getMemoryGraphData } from '../src/server/memoryService.js';
import { scanBibleRippleCandidates, proposeBibleFilePatches } from '../src/workflows/bible/ripple.js';
import { createIdeServer } from '../src/server/server.js';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';

function makeHttpRequest(server, method, urlPath, body = null) {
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
          ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data || '{}') });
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

describe('v36: Inline @/# tags, Memory Graph (Characters + Locations), RAG expansion & Tag APIs', () => {
  const tmpDirs = [];
  afterEach(async () => {
    while (tmpDirs.length > 0) {
      await fs.rm(tmpDirs.pop(), { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeDir() {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-v36-'));
    tmpDirs.push(d);
    return d;
  }

  it('1. Parses @Varun, @[Multi Word], @file#line, standalone #line, and ignores emails & code spans', () => {
    const sample = 'Contact user@example.com or `@ignored` — @Varun meets @[Young Man (Protagonist)] per @story-bible/characters.md#12 and #4.';
    const tags = extractInlineTags(sample);
    assert.deepEqual(tags.map((t) => t.raw), [
      '@Varun',
      '@[Young Man (Protagonist)]',
      '@story-bible/characters.md#12',
      '#4'
    ]);
    assert.equal(tags[2].filePath, 'story-bible/characters.md');
    assert.equal(tags[2].line, 12);
    assert.equal(tags[3].kind, 'line');
    assert.equal(tags[3].line, 4);
  });

  it('2. Extracts natural inline triple relationships (@Varun is mother of @Mira)', () => {
    const md = `# Characters

## Varun
- **Relationships:** @Varun is mother of @Mira; works near @[Harbor Gate].

## Mira
- **Role:** Student.
`;
    const locs = `# Locations

## Harbor Gate
- **Layout:** Stone archway.
`;
    const graph = buildStoryBibleGraph([
      { filePath: 'story-bible/characters.md', content: md },
      { filePath: 'story-bible/locations.md', content: locs }
    ]);
    assert.ok(graph.edges.some((e) => e.source === 'char-varun' && e.target === 'char-mira' && e.relation.includes('is mother of')));
    assert.ok(graph.edges.some((e) => e.source === 'char-varun' && e.target === 'loc-harbor-gate'));
  });

  it('3. expandTagReferencesForRag injects referenced Story Bible entries & #line windows without LLM calls', async () => {
    const cwd = await makeDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Varun\n- **Role:** Lighthouse keeper.\n\n## Mira\n- **Role:** Apprentice.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'locations.md'),
      '# Locations\n\n## Harbor Gate\nLine 4 detail: red lantern hanging.\n',
      'utf8'
    );

    const res = await expandTagReferencesForRag({
      queryText: 'What does @Varun keep at @story-bible/locations.md#4?',
      cwd,
      config: { apiTier: 'free' }
    });
    assert.ok(res.expandedQuery.includes('Varun'));
    assert.equal(res.directChunks.length, 2);
    assert.ok(res.directChunks.some((c) => c.section_title === 'Varun' && c.text.includes('Lighthouse keeper')));
    assert.ok(res.directChunks.some((c) => c.source_path === 'story-bible/locations.md' && c.text.includes('red lantern hanging')));
  });

  it('4. Memory Graph links beats to BOTH @Character and @Location nodes deterministically', async () => {
    const cwd = await makeDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.condensed', 'chapters', 'chapter-01'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Varun\n- **Role:** Keeper.\n\n## Mira\n- **Role:** Student.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'locations.md'),
      '# Locations\n\n## Harbor Gate\n- **Layout:** Gate.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'),
      `# Chapter 1 Condensed Continuity

### Beat 1: Dawn Watch
- **Facts & Milestones:** @Varun greets @Mira outside @[Harbor Gate].
- **Key Dialogue & Interactions:** Quiet nod.
- **Sensory & Atmospheric Anchors:** Cold salt wind.
`,
      'utf8'
    );

    const mem = await getMemoryGraphData(cwd);
    assert.equal(mem.characters.length, 2);
    assert.equal(mem.locations.length, 1);
    assert.equal(mem.locations[0].name, 'Harbor Gate');
    assert.deepEqual(mem.locations[0].linkedBeatIds, ['ch-1-beat-1']);
    assert.deepEqual(mem.chapters[0].beats[0].locations, ['Harbor Gate']);
    assert.equal(mem.stats.locationCount, 1);
  });

  it('5. at_tag migration deterministically removes legacy OKF / Links / [[...]] lines', async () => {
    const cwd = await makeDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      `# Characters

## Varun
- **OKF:** \`id: char-varun\` | \`type: character\` | \`status: active\`
- **Links:**
  - [[Mira|mother of]]
- **Role:** Keeper.
`,
      'utf8'
    );

    const scan = await scanBibleRippleCandidates({ cwd, config: { apiTier: 'paid' }, mode: 'at_tag' });
    assert.equal(scan.candidates.length, 1);
    assert.ok(scan.candidates[0].reason.includes('legacy'));

    const prop = await proposeBibleFilePatches({
      cwd,
      config: { apiTier: 'paid' },
      groqClient: {
        resolveModel: () => 'openai/gpt-oss-20b',
        quotaManager: { isPaidTier: () => true, recordGenerationEnd: () => {} },
        jsonCompletion: async () => ({ patches: [] })
      },
      mode: 'at_tag',
      targetFilePath: 'story-bible/characters.md'
    });
    assert.equal(prop.validPatches.length, 3);
    assert.ok(prop.validPatches.every((p) => p.operation === 'remove_line'));
  });

  it('6. detectLeakedTagsInProse catches @[...], @Entity, @file#line, and [[...]] while ignoring emails', () => {
    const leaks = detectLeakedTagsInProse('Email hello@world.com, then @Varun met @[Young Man] at @story-bible/locations.md#2.');
    assert.deepEqual(leaks.map((l) => l.token), ['@Varun', '@[Young Man]', '@story-bible/locations.md#2']);
  });

  it('7. /api/tags/suggest and /api/tags/resolve handle @, #line, missing, and path traversal safely', async () => {
    const cwd = await makeDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Young Man (Protagonist)\n- **Role:** Keeps memory.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
      '<!-- BEAT 1 -->\nQuiet opening.\n<!-- BEAT 2 -->\nSecond scene.\n',
      'utf8'
    );

    const cfg = getDefaultConfig();
    cfg.apiTier = 'free';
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
      const sugAt = await makeHttpRequest(server, 'GET', '/api/tags/suggest?mode=at&q=young');
      assert.equal(sugAt.status, 200);
      assert.ok(sugAt.json.items.some((it) => it.insertText === '@[Young Man (Protagonist)]'));

      const sugHash = await makeHttpRequest(server, 'GET', '/api/tags/suggest?mode=hash&targetFile=project/chapter-01/chapter.md');
      assert.equal(sugHash.status, 200);
      assert.ok(sugHash.json.items.some((it) => it.label.includes('Beat 2') && it.line === 3));

      const resEntry = await makeHttpRequest(server, 'POST', '/api/tags/resolve', { tag: '@[Young Man (Protagonist)]' });
      assert.equal(resEntry.status, 200);
      assert.equal(resEntry.json.kind, 'bible_entry');
      assert.equal(resEntry.json.targetKind, 'characters');
      assert.equal(resEntry.json.line, 3);

      const resLine = await makeHttpRequest(server, 'POST', '/api/tags/resolve', {
        tag: '#3',
        currentFilePath: 'project/chapter-01/chapter.md'
      });
      assert.equal(resLine.status, 200);
      assert.equal(resLine.json.kind, 'line');
      assert.equal(resLine.json.line, 3);

      const resTraversal = await makeHttpRequest(server, 'POST', '/api/tags/resolve', {
        tag: '@../../secret.md#1'
      });
      assert.equal(resTraversal.status, 400);
    } finally {
      await close();
    }
  });

  it('8. Repairs broken half-tags (@Young Man, @Elderly Passenger, @City Bus), strips fake @Neighbor, and auto-tags plain mentions', () => {
    const plotMd = `# Story Overview: I

## 1. Core Premise & Conflict
@Young Man who habitually rides the last @City Bus home forms an unlikely friendship with @Elderly Passenger (Old Man). He brings flowers for his @Deceased Wife. As the @Elderly Passenger (Old Man)'s memory fades, the @Young Man/narrator has a @Neighbor.

## 2. Narrative Timeline & Chronological Milestones
- **First Encounter:** The young man notices the elderly passenger boarding the city bus.
`;
    const charsMd = `# Characters

## Young Man (Protagonist)
- **Relationships:** Forms a nightly friendship with the Elderly Passenger; learns about the deceased wife through their conversations.

## Elderly Passenger (Old Man)
- **Relationships:** Shares stories with the Young Man.

## Deceased Wife
- **Role:** Remembered fondly.
`;
    const locsMd = `# Locations

## City Bus
- **Layout:** Last nightly bus.
`;

    const index = buildEntityTagIndex([
      { filePath: 'story-bible/plot-overview.md', content: plotMd },
      { filePath: 'story-bible/characters.md', content: charsMd },
      { filePath: 'story-bible/locations.md', content: locsMd }
    ]);

    // First-word generic prefixes must NEVER resolve by themselves
    assert.equal(index.resolveEntity('Young'), null);
    assert.equal(index.resolveEntity('Elderly'), null);
    assert.equal(index.resolveEntity('City'), null);
    assert.equal(index.resolveEntity('Deceased'), null);
    // Exact full headings and clean base phrases MUST resolve
    assert.equal(index.resolveEntity('Elderly Passenger')?.name, 'Elderly Passenger (Old Man)');
    assert.equal(index.resolveEntity('Old Man')?.name, 'Elderly Passenger (Old Man)');

    // Plot overview repair: half-tags upgraded to canonical @[...], fake @Neighbor stripped!
    const normPlot = normalizeAndAutoTagText(plotMd, index, { filePath: 'story-bible/plot-overview.md' });
    assert.equal(normPlot.changed, true);
    assert.ok(normPlot.text.includes('@[Young Man (Protagonist)] who habitually rides the last @[City Bus] home'));
    assert.ok(normPlot.text.includes('@[Elderly Passenger (Old Man)].'));
    assert.ok(normPlot.text.includes('his @[Deceased Wife].'));
    assert.ok(normPlot.text.includes("@[Elderly Passenger (Old Man)]'s memory fades"));
    assert.ok(!normPlot.text.includes('@Neighbor'));
    assert.ok(normPlot.text.includes('has a Neighbor.'));
    assert.ok(!normPlot.text.includes('@Young '));
    assert.ok(!normPlot.text.includes('@Elderly '));
    assert.ok(!normPlot.text.includes('@City '));
    assert.ok(!normPlot.text.includes('@Deceased '));
    // Structural heading untouched
    assert.ok(normPlot.text.includes('## 1. Core Premise & Conflict'));
    // Second section plain text auto-tagged deterministically
    assert.ok(normPlot.text.includes('The @[Young Man (Protagonist)] notices the @[Elderly Passenger (Old Man)] boarding the @[City Bus].'));

    // characters.md deterministic migration: self-name skipped, other characters tagged!
    const { patches } = buildDeterministicAtTagMigrationPatches(charsMd, index, 'story-bible/characters.md');
    assert.ok(patches.length >= 2);
    const ymPatch = patches.find((p) => p.targetHeading === 'Young Man (Protagonist)');
    assert.ok(ymPatch);
    assert.ok(ymPatch.after.includes('@[Elderly Passenger (Old Man)]'));
    assert.ok(ymPatch.after.includes('@[Deceased Wife]'));
    const epPatch = patches.find((p) => p.targetHeading === 'Elderly Passenger (Old Man)');
    assert.ok(epPatch);
    assert.ok(epPatch.after.includes('@[Young Man (Protagonist)]'));
  });

  it('9. Audit fixes: offline at_tag propose (no groqClient), @tag dialogue parsing, clean Pattern B relation labels, and ambiguous heading safety', async () => {
    // 9a. Pattern B clean edge label when listing two @tags with "and"
    const graph = buildStoryBibleGraph([
      {
        filePath: 'story-bible/characters.md',
        content: '# Characters\n\n## Young Man\n- **Relationships:** Meets @[Elderly Passenger] and @[Deceased Wife].\n\n## Elderly Passenger\n- **Role:** Friend.\n\n## Deceased Wife\n- **Role:** Memory.\n'
      }
    ]);
    const wifeEdge = graph.edges.find((e) => e.source === 'char-young-man' && e.target === 'char-deceased-wife');
    assert.ok(wifeEdge);
    assert.ok(!wifeEdge.relation.includes('@['), `Edge label leaked raw tag: ${wifeEdge.relation}`);

    // 9b. Ambiguous heading substring must not silently jump to the wrong heading
    const idx = buildEntityTagIndex([
      {
        filePath: 'story-bible/characters.md',
        content: '# Characters\n\n## Young Man\n- **Role:** A.\n\n## Old Man\n- **Role:** B.\n'
      }
    ]);
    const amb = idx.resolveTag('@story-bible/characters.md/Man');
    assert.equal(amb.kind, 'file'); // falls back to file, NOT silently picking Old Man/Young Man

    // 9c. planParser & plan/critic parse inline @tag dialogue turns cleanly
    const { parseBeatsFromPlan } = await import('../src/parsers/planParser.js');
    const { runDeterministicPlanChecks } = await import('../src/workflows/plan/critic.js');
    const beatMd = `### Beat 1: Greeting\n- **Characters:** @Varun, @Mira\n- **Setting:** @[Harbor Gate]\n- **Beat Outline:**\n1. @Varun to @Mira (softly): "Stay close."\n`;
    const parsed = parseBeatsFromPlan(beatMd)[0];
    assert.equal(parsed.dialogueTags.length, 1);
    assert.equal(parsed.dialogueTags[0].speaker, 'Varun');
    assert.equal(parsed.dialogueTags[0].listener, 'Mira');
    const detCheck = runDeterministicPlanChecks({
      beatPlanMarkdown: beatMd,
      knownCharacterNames: new Set(['varun', 'mira'])
    });
    assert.equal(detCheck.checklist.dialogueTagged, true);

    // 9d. /api/bible/ripple/propose in at_tag mode works even when groqClient is null (0 tokens)
    const cwd = await makeDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Varun\n- **Relationships:** Trusts Mira.\n\n## Mira\n- **Role:** Student.\n',
      'utf8'
    );
    const cfg = getDefaultConfig();
    cfg.apiTier = 'free';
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
      const propRes = await makeHttpRequest(server, 'POST', '/api/bible/ripple/propose', {
        mode: 'at_tag',
        targetFilePath: 'story-bible/characters.md'
      });
      assert.equal(propRes.status, 200);
      assert.ok(propRes.json.validPatches.some((p) => p.after.includes('@Mira')));
    } finally {
      await close();
    }
  });
});
