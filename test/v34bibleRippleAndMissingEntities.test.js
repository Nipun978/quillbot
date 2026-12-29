import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  loadIgnoredEntities,
  addIgnoredEntity,
  removeIgnoredEntity,
  isEntityIgnored
} from '../src/config/ignoredEntitiesManager.js';
import {
  validateBiblePatch,
  applySelectedPatches,
  extractNewlyIntroducedEntities
} from '../src/parsers/biblePatcher.js';
import {
  listEligibleRippleFiles,
  scanBibleRippleCandidates,
  proposeBibleFilePatches,
  applyBibleRippleFile
} from '../src/workflows/bible/ripple.js';
import {
  detectMissingBibleEntities,
  filterResolvedMissingEntities,
  loadKnownStoryBibleLocationNames,
  runPlanCritic
} from '../src/workflows/plan/critic.js';
import { createIdeServer } from '../src/server/server.js';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';

async function makeTempDir(prefix = 'qb-v34-') {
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

describe('v34: Story Bible targeted ripple updates & missing entity Quick-Add', () => {
  let tmpDirs = [];

  beforeEach(() => {
    tmpDirs = [];
  });

  afterEach(async () => {
    for (const d of tmpDirs) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('1. ignoredEntitiesManager persists, deduplicates, and removes dismissed entities without touching story-bible/', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    const empty = await loadIgnoredEntities(cwd);
    assert.deepEqual(empty.characters, []);
    assert.deepEqual(empty.locations, []);

    await addIgnoredEntity(cwd, { kind: 'characters', name: 'Dockhand' });
    await addIgnoredEntity(cwd, { kind: 'characters', name: 'dockhand' }); // duplicate
    await addIgnoredEntity(cwd, { kind: 'locations', name: 'Old Pier' });

    const loaded = await loadIgnoredEntities(cwd);
    assert.equal(loaded.characters.length, 1);
    assert.equal(loaded.locations.length, 1);
    assert.equal(isEntityIgnored(loaded, 'characters', 'Dockhand'), true);
    assert.equal(isEntityIgnored(loaded, 'locations', 'old pier'), true);
    assert.equal(isEntityIgnored(loaded, 'characters', 'Maren'), false);

    // Must never create story-bible/
    await assert.rejects(() => fs.access(path.join(cwd, 'story-bible')));

    const afterRemove = await removeIgnoredEntity(cwd, { kind: 'characters', name: 'dockhand' });
    assert.equal(afterRemove.characters.length, 0);
    assert.equal(afterRemove.locations.length, 1);
  });

  it('2. biblePatcher applies exact anchor-verified ops, preserves CRLF, and rejects invalid/self patches', () => {
    const crlfContent = [
      '# Characters',
      '',
      '## Maren Solis',
      '- **Role:** Harbour cartographer.',
      '- **Motivation:** Find the ledger.',
      '',
      '## Tessa Solis',
      '- **Role:** Archivist.'
    ].join('\r\n') + '\r\n';

    // Valid append_bullet
    const validBullet = {
      id: 'p-1',
      targetHeading: 'Maren Solis',
      operation: 'append_bullet',
      before: '',
      after: '- **Relationships:** Older sister to Tessa Solis.'
    };
    assert.equal(validateBiblePatch(crlfContent, validBullet, { excludedHeading: 'Tessa Solis' }).valid, true);

    // Reject self-edit targeting excludedHeading
    const selfPatch = {
      id: 'p-self',
      targetHeading: 'Tessa Solis',
      operation: 'append_bullet',
      before: '',
      after: '- **Notes:** Self patch.'
    };
    assert.equal(validateBiblePatch(crlfContent, selfPatch, { excludedHeading: 'Tessa Solis' }).valid, false);

    // Reject missing verbatim anchor
    const badAnchor = {
      id: 'p-bad',
      targetHeading: 'Maren Solis',
      operation: 'replace_line',
      before: 'NONEXISTENT LINE',
      after: 'Updated line'
    };
    assert.equal(validateBiblePatch(crlfContent, badAnchor).valid, false);

    // Valid replace_line + insert_after
    const repLine = {
      id: 'p-2',
      targetHeading: 'Maren Solis',
      operation: 'replace_line',
      before: '- **Motivation:** Find the ledger.',
      after: '- **Motivation:** Recover her brother\'s ledger with Tessa.'
    };

    const res = applySelectedPatches(crlfContent, [validBullet, repLine, badAnchor, selfPatch], ['p-1', 'p-2', 'p-bad', 'p-self'], {
      excludedHeading: 'Tessa Solis'
    });
    assert.equal(res.changed, true);
    assert.equal(res.applied.length, 2);
    assert.equal(res.rejected.length, 2);
    assert.ok(res.nextContent.includes('\r\n'), 'CRLF line endings must be preserved');
    assert.ok(res.nextContent.includes('Older sister to Tessa Solis.'));
    assert.ok(res.nextContent.includes('Recover her brother\'s ledger with Tessa.'));
    // Unrelated Tessa section untouched
    assert.ok(res.nextContent.includes('## Tessa Solis\r\n- **Role:** Archivist.'));

    // Reject ambiguous duplicate anchor
    const dupContent = '# Lore\n\n## Rules\n- Same line.\n- Same line.\n';
    const amb = validateBiblePatch(dupContent, {
      targetHeading: 'Rules',
      operation: 'replace_line',
      before: '- Same line.',
      after: '- Different line.'
    });
    assert.equal(amb.valid, false);
    assert.match(amb.reason, /Ambiguous/i);

    // Reject duplicate append_bullet
    const dupBullet = validateBiblePatch(res.nextContent, validBullet);
    assert.equal(dupBullet.valid, false);
    assert.match(dupBullet.reason, /duplicate/i);
  });

  it('3. extractNewlyIntroducedEntities finds only new entities in added lines respecting known/ignored/visited', () => {
    const before = '## Maren Solis\n- **Role:** Cartographer.\n';
    const after = '## Maren Solis\n- **Role:** Cartographer.\n- **Relationships:** Works with Warden Pell near Black Reef Beacon and mentions Ghost Skipper.\n';
    const found = extractNewlyIntroducedEntities({
      beforeContent: before,
      afterContent: after,
      targetFilePath: 'story-bible/characters.md',
      knownCharacterNames: new Set(['maren', 'maren solis']),
      knownLocationNames: new Set(),
      ignoredEntities: { version: 1, characters: [{ name: 'Ghost Skipper', key: 'ghost skipper' }], locations: [] },
      visitedKeys: new Set()
    });

    const names = found.map((e) => e.name);
    assert.ok(names.includes('Warden Pell'));
    assert.ok(names.includes('Black Reef Beacon'));
    assert.ok(!names.includes('Maren Solis'));
    assert.ok(!names.includes('Ghost Skipper'));
  });

  it('4. ripple engine respects Free vs Paid file scope, excludes references/, uses cooldowns, creates backups, and guards mtimeMs', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await fs.mkdir(path.join(cwd, 'story-bible', 'references'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Maren Solis\n- **Role:** Cartographer at Lowhaven Quay.\n\n## Tessa Solis\n- **Role:** Sister to Maren Solis.\n',
      'utf8'
    );
    await fs.writeFile(path.join(cwd, 'story-bible', 'locations.md'), '# Locations\n\n## Lowhaven Quay\n- **Layout:** Basalt pier.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'plot-overview.md'), '# Plot\n\n## Act 1\n- Maren prepares to sail.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'world-and-lore.md'), '# Lore\n\n## Guild\n- Outer Shoals Guild.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'factions.md'), '# Factions\n\n## Tidekeepers\n- Tessa Solis once worked here.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'references', 'notes.md'), '# Ref\n\n## Raw Notes\n- Maren Solis.\n', 'utf8');

    const freeFiles = await listEligibleRippleFiles(cwd, { apiTier: 'free' });
    assert.equal(freeFiles.includes('story-bible/factions.md'), false);
    assert.equal(freeFiles.includes('story-bible/references/notes.md'), false);
    assert.equal(freeFiles.length, 4);

    const paidFiles = await listEligibleRippleFiles(cwd, { apiTier: 'paid' });
    assert.equal(paidFiles.includes('story-bible/factions.md'), true);
    assert.equal(paidFiles.includes('story-bible/references/notes.md'), false);

    const scan = await scanBibleRippleCandidates({
      cwd,
      config: { apiTier: 'paid' },
      kind: 'characters',
      entityName: 'Tessa Solis',
      entityContent: '## Tessa Solis\n- **Relationships:** Sister to Maren Solis at Lowhaven Quay.'
    });
    assert.ok(scan.candidates.some((c) => c.filePath === 'story-bible/characters.md' && c.defaultSelected));
    assert.ok(scan.candidates.some((c) => c.filePath === 'story-bible/locations.md' && c.defaultSelected));
    assert.equal(scan.candidates.some((c) => c.filePath === 'story-bible/references/notes.md'), false);

    let cooldownCalled = false;
    const mockGroq = {
      resolveModel: () => 'openai/gpt-oss-20b',
      quotaManager: {
        isPaidTier: () => false,
        recordGenerationEnd: () => {},
        enforceSmartRateLimit: async () => {
          cooldownCalled = true;
          return 0;
        }
      },
      jsonCompletion: async () => ({
        patches: [
          {
            targetHeading: 'Maren Solis',
            operation: 'append_bullet',
            before: '',
            after: '- **Relationships:** Sister to Tessa Solis, allied with Archivist Bren.',
            rationale: 'Mirrors sibling link.'
          },
          {
            targetHeading: 'Tessa Solis',
            operation: 'append_bullet',
            before: '',
            after: '- **Notes:** Should be rejected.',
            rationale: 'Self target.'
          }
        ]
      })
    };

    const proposal = await proposeBibleFilePatches({
      cwd,
      config: { apiTier: 'free', cooldownSeconds: 10 },
      groqClient: mockGroq,
      triggerKind: 'characters',
      triggerName: 'Tessa Solis',
      triggerContent: '## Tessa Solis\n- Sister to Maren Solis.',
      targetFilePath: 'story-bible/characters.md',
      matchedSections: ['Maren Solis']
    });
    assert.equal(cooldownCalled, true);
    assert.equal(proposal.validPatches.length, 1);
    assert.equal(proposal.rejectedPatches.length, 1);

    // Reject stale mtimeMs conflict
    await assert.rejects(
      () =>
        applyBibleRippleFile({
          cwd,
          targetFilePath: 'story-bible/characters.md',
          expectedMtimeMs: proposal.mtimeMs - 5000,
          patches: proposal.validPatches,
          selectedPatchIds: [proposal.validPatches[0].id],
          triggerKind: 'characters',
          triggerName: 'Tessa Solis'
        }),
      /modified on disk/i
    );

    let synced = false;
    const applied = await applyBibleRippleFile({
      cwd,
      targetFilePath: 'story-bible/characters.md',
      expectedMtimeMs: proposal.mtimeMs,
      patches: proposal.validPatches,
      selectedPatchIds: [proposal.validPatches[0].id],
      triggerKind: 'characters',
      triggerName: 'Tessa Solis',
      performSync: async () => { synced = true; }
    });
    assert.equal(applied.changed, true);
    assert.ok(applied.backupPath);
    assert.equal(synced, true);
    assert.ok(applied.newEntities.some((e) => e.name.includes('Bren')));
  });

  it('5. Plan Critic flags ALL missing characters & locations (author-typed and AI-added) in missingEntities[] while honoring ignored list', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '## Maren Solis\n- Cartographer.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'locations.md'), '## Lowhaven Quay\n- Harbour.\n', 'utf8');
    await addIgnoredEntity(cwd, { kind: 'locations', name: 'Old Salt Shack' });

    const planMd = `### Beat 1: Harbor Watch
- **Characters:** Maren Solis, Warden Pell
- **Setting:** Black Reef Beacon, Old Salt Shack, before dawn
- **Beat Outline:**
1. Maren Solis to Warden Pell (low): "Check the lantern."
- **Author's Notes:** Introduce Warden Pell at Black Reef Beacon.
- **Beat Instructions:** Crisp.`;

    const res = await runPlanCritic({
      beatPlanMarkdown: planMd,
      authorOriginalNotes: 'Introduce Warden Pell at Black Reef Beacon.',
      authorGuidance: 'Warden Pell meets Maren Solis at Black Reef Beacon and Old Salt Shack.',
      cwd,
      groqClient: {
        jsonCompletion: async () => ({
          checklist: { quotesPreserved: true, dialogueTagged: true, noInventions: true, speakerAligned: true },
          passed: true,
          severity: 'none',
          issues: [],
          missingEntities: [
            { kind: 'characters', name: 'Ferryman Cor', context: 'Mentioned implicitly', suggestedRole: 'Ferryman' }
          ]
        })
      },
      config: { generation: { enablePlanCritic: true } }
    });

    assert.equal(res.passed, true);
    assert.ok(res.missingEntities.some((e) => e.kind === 'characters' && e.name === 'Warden Pell'));
    assert.ok(res.missingEntities.some((e) => e.kind === 'locations' && e.name === 'Black Reef Beacon'));
    assert.ok(res.missingEntities.some((e) => e.kind === 'characters' && e.name === 'Ferryman Cor'));
    assert.equal(res.missingEntities.some((e) => e.name === 'Old Salt Shack'), false);

    // After adding Warden Pell, filterResolvedMissingEntities clears him immediately
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '## Maren Solis\n- Cartographer.\n\n## Warden Pell\n- Excise officer.\n',
      'utf8'
    );
    const knownLocations = await loadKnownStoryBibleLocationNames(cwd);
    const filtered = filterResolvedMissingEntities(res.missingEntities, {
      knownCharacterNames: new Set(['maren', 'maren solis', 'warden', 'warden pell']),
      knownLocationNames: knownLocations,
      ignoredEntities: await loadIgnoredEntities(cwd)
    });
    assert.equal(filtered.some((e) => e.name === 'Warden Pell'), false);
    assert.ok(filtered.some((e) => e.name === 'Black Reef Beacon'));

    // Pure helper sanity
    const detOnly = detectMissingBibleEntities({
      beatPlanMarkdown: planMd,
      knownCharacterNames: new Set(['maren', 'maren solis']),
      knownLocationNames: knownLocations,
      ignoredEntities: await loadIgnoredEntities(cwd)
    });
    assert.ok(detOnly.some((e) => e.name === 'Warden Pell'));
  });

  it('6. Server REST API exposes /api/bible/ignored, /api/bible/ripple/*, and /api/wizard/plan/entity-resolved', async () => {
    const cwd = await makeTempDir();
    tmpDirs.push(cwd);

    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '# Characters\n\n## Maren Solis\n- Cartographer.\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'story-bible', 'locations.md'), '# Locations\n\n## Lowhaven Quay\n- Pier.\n', 'utf8');

    const cfg = getDefaultConfig();
    cfg.apiTier = 'paid';
    cfg.groqApiKey = 'gsk_test';
    await saveConfig(cfg, cwd);

    const mockGroq = {
      resolveModel: () => 'openai/gpt-oss-20b',
      quotaManager: {
        isPaidTier: () => true,
        recordGenerationEnd: () => {},
        updateConfig: () => {},
        getDashboardData: async () => ({ tier: 'paid', isPaid: true, dailyRemainingPct: 100, models: [] })
      },
      jsonCompletion: async () => ({
        patches: [
          {
            targetHeading: 'Maren Solis',
            operation: 'append_bullet',
            before: '',
            after: '- **Relationships:** Allied with Captain Vance.',
            rationale: 'Canon link.'
          }
        ]
      })
    };

    const { server, close } = await createIdeServer({
      cwd,
      port: 0,
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      reranker: null
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      // Ignored entities API
      const postIgn = await makeHttpRequest(server, 'POST', '/api/bible/ignored', { kind: 'characters', name: 'Dockhand' });
      assert.equal(postIgn.status, 200);
      assert.equal(postIgn.json.ignored.characters.length, 1);

      const getIgn = await makeHttpRequest(server, 'GET', '/api/bible/ignored');
      assert.equal(getIgn.json.ignored.characters[0].name, 'Dockhand');

      // Ripple scan
      const scanRes = await makeHttpRequest(server, 'POST', '/api/bible/ripple/scan', {
        kind: 'characters',
        name: 'Captain Vance',
        content: '## Captain Vance\n- Allied with Maren Solis at Lowhaven Quay.'
      });
      assert.equal(scanRes.status, 200);
      assert.ok(scanRes.json.candidates.some((c) => c.filePath === 'story-bible/characters.md'));

      // Ripple propose (NDJSON stream)
      const propRes = await makeHttpRequest(
        server,
        'POST',
        '/api/bible/ripple/propose',
        {
          triggerKind: 'characters',
          triggerName: 'Captain Vance',
          triggerContent: '## Captain Vance\n- Allied with Maren Solis.',
          targetFilePath: 'story-bible/characters.md',
          matchedSections: ['Maren Solis'],
          stream: true
        },
        { Accept: 'application/x-ndjson' }
      );
      assert.equal(propRes.status, 200);
      const events = propRes.text.trim().split('\n').map((l) => JSON.parse(l));
      const finalEvt = events.find((e) => e.type === 'result');
      assert.ok(finalEvt);
      assert.equal(finalEvt.data.validPatches.length, 1);

      // Ripple apply
      const applyRes = await makeHttpRequest(server, 'POST', '/api/bible/ripple/apply', {
        targetFilePath: 'story-bible/characters.md',
        expectedMtimeMs: finalEvt.data.mtimeMs,
        patches: finalEvt.data.validPatches,
        selectedPatchIds: [finalEvt.data.validPatches[0].id],
        triggerKind: 'characters',
        triggerName: 'Captain Vance',
        visitedKeys: ['characters:captain vance']
      });
      assert.equal(applyRes.status, 200);
      assert.equal(applyRes.json.changed, true);

      const updatedChars = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
      assert.ok(updatedChars.includes('Allied with Captain Vance.'));

      // Delete ignored
      const delIgn = await makeHttpRequest(server, 'DELETE', '/api/bible/ignored?kind=characters&name=Dockhand');
      assert.equal(delIgn.status, 200);
      assert.equal(delIgn.json.ignored.characters.length, 0);
    } finally {
      await close();
    }
  });
});
