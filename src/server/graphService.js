import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildStoryBibleGraph,
  buildOneHopKnowledgeGraphXml
} from '../parsers/tagParser.js';
import { listEligibleRippleFiles } from '../workflows/bible/ripple.js';
import { resolveSafeWorkspacePath, assertRealPathInsideRoot } from './workspaceService.js';

export const BIBLE_GRAPH_LAYOUT_REL_PATH = '.quillbot/bible-graph-layout.json';

async function readGraphLayout(cwd) {
  const layoutPath = path.join(cwd, BIBLE_GRAPH_LAYOUT_REL_PATH);
  try {
    const raw = await fs.readFile(layoutPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.nodes && typeof parsed.nodes === 'object') {
      return { nodes: parsed.nodes };
    }
  } catch {}
  return { nodes: {} };
}

export async function saveStoryBibleGraphLayout(cwd, layout = {}) {
  const dir = path.join(cwd, '.quillbot');
  await fs.mkdir(dir, { recursive: true });
  const incomingNodes = layout?.nodes && typeof layout.nodes === 'object' ? layout.nodes : {};
  const sanitized = {};
  for (const [key, pos] of Object.entries(incomingNodes)) {
    if (
      key &&
      pos &&
      typeof pos === 'object' &&
      Number.isFinite(Number(pos.x)) &&
      Number.isFinite(Number(pos.y))
    ) {
      sanitized[String(key)] = {
        x: Math.round(Number(pos.x)),
        y: Math.round(Number(pos.y))
      };
    }
  }
  const result = { nodes: sanitized };
  await fs.writeFile(path.join(cwd, BIBLE_GRAPH_LAYOUT_REL_PATH), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return result;
}

async function readEligibleBibleFiles(cwd, config = {}) {
  const eligible = await listEligibleRippleFiles(cwd, config);
  const files = [];
  for (const relPath of eligible) {
    try {
      const { fullPath } = resolveSafeWorkspacePath(cwd, relPath);
      await assertRealPathInsideRoot(cwd, fullPath);
      const content = await fs.readFile(fullPath, 'utf8');
      files.push({ filePath: relPath, content });
    } catch {}
  }
  return files;
}

export async function getStoryBibleGraphData(cwd, config = {}) {
  const files = await readEligibleBibleFiles(cwd, config);
  const graph = buildStoryBibleGraph(files);
  const layout = await readGraphLayout(cwd);
  return {
    ...graph,
    layout,
    files: files.map((f) => f.filePath)
  };
}

/**
 * Zero-LLM-token helper that builds a deterministic 1-hop <entity_knowledge_graph>
 * XML block for chapter/beat planning and entity generation prompts.
 */
export async function loadStoryBibleGraphContext(cwd, config = {}, seedTexts = [], maxChars = 1800) {
  try {
    const files = await readEligibleBibleFiles(cwd, config);
    if (files.length === 0) return '';
    const graph = buildStoryBibleGraph(files);
    return buildOneHopKnowledgeGraphXml(graph, seedTexts, maxChars);
  } catch {
    return '';
  }
}
