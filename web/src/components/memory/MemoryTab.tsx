import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  BookOpen,
  Code2,
  Database,
  FileText,
  Layers,
  Loader2,
  MapPin,
  Network,
  RefreshCw,
  RotateCcw,
  Save,
  User,
  X
} from 'lucide-react';
import type {
  BibleEntityKind,
  MemoryBeatNode,
  MemoryChapterNode,
  MemoryCharacterNode,
  MemoryGraphData,
  MemoryLayout,
  MemoryLocationNode,
  MemoryStorySection,
  ThemeMode
} from '../../types/ide';
import { TagText } from '../common/TagText';

interface MemoryTabProps {
  theme: ThemeMode;
  onFetchMemory: () => Promise<MemoryGraphData>;
  onSaveLayout: (layout: MemoryLayout) => Promise<{ layout: MemoryLayout }>;
  onSaveBeat: (payload: {
    chapterNum: number;
    beatNum: number;
    title?: string;
    facts?: string;
    dialogue?: string;
    sensory?: string;
    endState?: string;
  }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
  onSaveStorySection: (payload: {
    sectionId?: string;
    title?: string;
    facts?: string;
    endState?: string;
  }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
  onSaveRaw: (payload: {
    target: 'story-so-far' | 'chapter';
    chapterNum?: number | null;
    content: string;
  }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
  onOpenBibleEntity?: (kind: BibleEntityKind, name: string) => void;
  onOpenFile?: (relPath: string) => void;
}

type SelectedMemoryItem =
  | { kind: 'beat'; beat: MemoryBeatNode }
  | { kind: 'storySection'; section: MemoryStorySection }
  | { kind: 'chapter'; chapter: MemoryChapterNode }
  | { kind: 'character'; character: MemoryCharacterNode }
  | { kind: 'location'; location: MemoryLocationNode };

function StoryHubNode({ data }: NodeProps) {
  const d = data as { label: string; chapterCount: number; beatCount: number; totalWords: number };
  return (
    <div
      className="rounded-xl border-2 px-4 py-3 shadow-lg min-w-[200px]"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: 'var(--accent)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="source" position={Position.Bottom} style={{ background: 'var(--accent)' }} />
      <Handle type="source" position={Position.Right} id="right" style={{ background: 'var(--accent)' }} />
      <div className="flex items-center gap-2 text-xs font-semibold">
        <Database className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
        <span>{d.label}</span>
      </div>
      <div className="text-[10px] mt-1" style={{ color: 'var(--text-secondary)' }}>
        {d.chapterCount} ch · {d.beatCount} beats · {d.totalWords.toLocaleString()} words
      </div>
    </div>
  );
}

function StorySectionNode({ data, selected }: NodeProps) {
  const d = data as { section: MemoryStorySection };
  return (
    <div
      className="rounded-xl border px-3 py-2.5 shadow-md w-[230px] cursor-pointer transition-all"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: selected ? 'var(--accent)' : 'var(--success-border)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="target" position={Position.Top} style={{ background: 'var(--success)' }} />
      <Handle type="source" position={Position.Bottom} style={{ background: 'var(--success)' }} />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold truncate">
        <BookOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
        <span className="truncate">{d.section.title}</span>
      </div>
      <div className="text-[10px] mt-1 line-clamp-3 leading-snug" style={{ color: 'var(--text-secondary)' }}>
        {d.section.facts ? <TagText text={d.section.facts} currentFilePath=".condensed/story-so-far.md" /> : 'Click to edit story summary…'}
      </div>
    </div>
  );
}

function ChapterCardNode({ data, selected }: NodeProps) {
  const d = data as { chapter: MemoryChapterNode };
  return (
    <div
      className="rounded-xl border px-3.5 py-2.5 shadow-md w-[220px] cursor-pointer transition-all"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: selected ? 'var(--accent)' : 'var(--cyan)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="target" position={Position.Top} style={{ background: 'var(--cyan)' }} />
      <Handle type="source" position={Position.Bottom} style={{ background: 'var(--cyan)' }} />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold min-w-0">
          <Layers className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
          <span className="truncate">Ch {d.chapter.chapterNum}</span>
        </div>
        <span className="text-[10px] tabular-nums shrink-0" style={{ color: 'var(--text-muted)' }}>
          {d.chapter.beats.length} beats
        </span>
      </div>
      <div className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-secondary)' }}>
        {d.chapter.title}
      </div>
    </div>
  );
}

function BeatCardNode({ data, selected }: NodeProps) {
  const d = data as { beat: MemoryBeatNode };
  return (
    <div
      className="rounded-lg border px-3 py-2.5 shadow-sm w-[240px] cursor-pointer transition-all"
      style={{
        background: 'var(--bg-panel)',
        borderColor: selected ? 'var(--accent)' : 'var(--border-strong)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="target" position={Position.Top} style={{ background: 'var(--border-strong)' }} />
      <Handle type="source" position={Position.Bottom} style={{ background: 'var(--border-strong)' }} />
      <Handle type="target" position={Position.Right} id="char-in" style={{ background: 'var(--accent)' }} />
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--accent-hover)' }}>
          Ch {d.beat.chapterNum} · Beat {d.beat.num}
        </span>
        <span className="text-[9px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {d.beat.wordCount}w
        </span>
      </div>
      <div className="text-[11px] font-medium mt-0.5 truncate">{d.beat.title}</div>
      <div className="text-[10px] mt-1 line-clamp-2 leading-snug" style={{ color: 'var(--text-secondary)' }}>
        {d.beat.facts ? <TagText text={d.beat.facts} /> : 'No facts recorded yet.'}
      </div>
      {((d.beat.characters.length > 0) || ((d.beat.locations?.length || 0) > 0)) && (
        <div className="flex flex-wrap gap-1 mt-1.5">
          {d.beat.characters.slice(0, 2).map((ch) => (
            <span
              key={`c-${ch}`}
              className="text-[9px] px-1.5 py-0.5 rounded-full border"
              style={{
                borderColor: 'var(--accent)',
                background: 'var(--accent-soft)',
                color: 'var(--accent-hover)'
              }}
            >
              @{ch}
            </span>
          ))}
          {(d.beat.locations || []).slice(0, 2).map((loc) => (
            <span
              key={`l-${loc}`}
              className="text-[9px] px-1.5 py-0.5 rounded-full border"
              style={{
                borderColor: 'rgba(34, 211, 238, 0.45)',
                background: 'rgba(34, 211, 238, 0.12)',
                color: 'var(--cyan, #22d3ee)'
              }}
            >
              @{loc}
            </span>
          ))}
          {(d.beat.characters.length + (d.beat.locations?.length || 0)) > 4 && (
            <span className="text-[9px]" style={{ color: 'var(--text-muted)' }}>
              +{d.beat.characters.length + (d.beat.locations?.length || 0) - 4}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function CharacterLinkNode({ data, selected }: NodeProps) {
  const d = data as { character: MemoryCharacterNode };
  return (
    <div
      className="rounded-full border px-3 py-1.5 shadow-sm cursor-pointer transition-all flex items-center gap-1.5"
      style={{
        background: 'var(--accent-soft)',
        borderColor: selected ? 'var(--accent-hover)' : 'var(--accent)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="source" position={Position.Left} style={{ background: 'var(--accent)' }} />
      <User className="w-3 h-3 shrink-0" style={{ color: 'var(--accent-hover)' }} />
      <span className="text-[11px] font-medium whitespace-nowrap">@{d.character.name}</span>
      <span className="text-[9px] opacity-70 tabular-nums">({d.character.linkedBeatIds.length})</span>
    </div>
  );
}

function LocationLinkNode({ data, selected }: NodeProps) {
  const d = data as { location: MemoryLocationNode };
  return (
    <div
      className="rounded-full border px-3 py-1.5 shadow-sm cursor-pointer transition-all flex items-center gap-1.5"
      style={{
        background: 'rgba(34, 211, 238, 0.12)',
        borderColor: selected ? 'var(--cyan, #22d3ee)' : 'rgba(34, 211, 238, 0.5)',
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="source" position={Position.Left} style={{ background: 'var(--cyan, #22d3ee)' }} />
      <MapPin className="w-3 h-3 shrink-0" style={{ color: 'var(--cyan, #22d3ee)' }} />
      <span className="text-[11px] font-medium whitespace-nowrap">@{d.location.name}</span>
      <span className="text-[9px] opacity-70 tabular-nums">({d.location.linkedBeatIds.length})</span>
    </div>
  );
}

const NODE_TYPES = {
  storyHub: StoryHubNode,
  storySection: StorySectionNode,
  chapterNode: ChapterCardNode,
  beatNode: BeatCardNode,
  characterNode: CharacterLinkNode,
  locationNode: LocationLinkNode
};

function buildGraphFromData(data: MemoryGraphData): { nodes: Node[]; edges: Edge[] } {
  const saved = data.layout?.nodes || {};
  const posFor = (id: string, fallback: { x: number; y: number }) => saved[id] || fallback;

  const nodes: Node[] = [];
  const edges: Edge[] = [];

  const colSpacing = 290;
  const totalCols = Math.max(1, data.chapters.length);
  const centerX = ((totalCols - 1) * colSpacing) / 2;

  nodes.push({
    id: 'story-hub',
    type: 'storyHub',
    position: posFor('story-hub', { x: centerX, y: 20 }),
    data: {
      label: 'Story Memory',
      chapterCount: data.stats.chapterCount,
      beatCount: data.stats.beatCount,
      totalWords: data.stats.totalWords
    }
  });

  // Story summary sections (from story-so-far.md)
  const sections = data.storySoFar.sections || [];
  sections.forEach((sec, idx) => {
    const secId = `section:${sec.id}`;
    const secX = idx * 270 - ((sections.length - 1) * 270) / 2 + centerX;
    nodes.push({
      id: secId,
      type: 'storySection',
      position: posFor(secId, { x: secX, y: 130 }),
      data: { section: sec }
    });
    edges.push({
      id: `e-hub-${secId}`,
      source: 'story-hub',
      target: secId,
      style: { stroke: 'var(--success)', strokeWidth: 1.5, opacity: 0.7 }
    });
  });

  // Chapter columns and beat stacks
  const chapterY = sections.length > 0 ? 290 : 140;
  data.chapters.forEach((ch, chIdx) => {
    const chId = `chapter:${ch.chapterNum}`;
    const x = chIdx * colSpacing;
    nodes.push({
      id: chId,
      type: 'chapterNode',
      position: posFor(chId, { x, y: chapterY }),
      data: { chapter: ch }
    });

    const matchingSection = sections.find((s) => s.chapterNum === ch.chapterNum);
    edges.push({
      id: `e-${matchingSection ? matchingSection.id : 'hub'}-${chId}`,
      source: matchingSection ? `section:${matchingSection.id}` : 'story-hub',
      target: chId,
      style: { stroke: 'var(--cyan)', strokeWidth: 1.5, opacity: 0.7 }
    });

    let prevId = chId;
    ch.beats.forEach((beat, bIdx) => {
      const bId = `beat:${beat.id}`;
      nodes.push({
        id: bId,
        type: 'beatNode',
        position: posFor(bId, { x: x - 10, y: chapterY + 120 + bIdx * 145 }),
        data: { beat }
      });
      edges.push({
        id: `e-${prevId}-${bId}`,
        source: prevId,
        target: bId,
        style: { stroke: 'var(--border-strong)', strokeWidth: 1.4 }
      });
      prevId = bId;
    });
  });

  // Character & Location link nodes parked along right edge
  const charBaseX = totalCols * colSpacing + 60;
  data.characters.forEach((char, idx) => {
    const cId = `char:${char.id}`;
    nodes.push({
      id: cId,
      type: 'characterNode',
      position: posFor(cId, { x: charBaseX, y: chapterY + idx * 58 }),
      data: { character: char }
    });
    char.linkedBeatIds.forEach((beatId) => {
      edges.push({
        id: `e-${cId}-${beatId}`,
        source: cId,
        target: `beat:${beatId}`,
        targetHandle: 'char-in',
        animated: false,
        style: { stroke: 'var(--accent)', strokeWidth: 1, strokeDasharray: '4 4', opacity: 0.55 }
      });
    });
  });

  const locStartY = chapterY + data.characters.length * 58 + (data.characters.length > 0 ? 36 : 0);
  (data.locations || []).forEach((loc, idx) => {
    const lId = `loc:${loc.id}`;
    nodes.push({
      id: lId,
      type: 'locationNode',
      position: posFor(lId, { x: charBaseX, y: locStartY + idx * 58 }),
      data: { location: loc }
    });
    loc.linkedBeatIds.forEach((beatId) => {
      edges.push({
        id: `e-${lId}-${beatId}`,
        source: lId,
        target: `beat:${beatId}`,
        targetHandle: 'char-in',
        animated: false,
        style: { stroke: 'var(--cyan, #22d3ee)', strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.55 }
      });
    });
  });

  return { nodes, edges };
}

export function MemoryTab({
  theme,
  onFetchMemory,
  onSaveLayout,
  onSaveBeat,
  onSaveStorySection,
  onSaveRaw,
  onOpenBibleEntity,
  onOpenFile
}: MemoryTabProps) {
  const [data, setData] = useState<MemoryGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'graph' | 'raw'>('graph');
  const [selected, setSelected] = useState<SelectedMemoryItem | null>(null);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const layoutSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Side drawer edit fields
  const [editTitle, setEditTitle] = useState('');
  const [editFacts, setEditFacts] = useState('');
  const [editDialogue, setEditDialogue] = useState('');
  const [editSensory, setEditSensory] = useState('');
  const [editEndState, setEditEndState] = useState('');
  const [savingNode, setSavingNode] = useState(false);

  // Raw Markdown fallback state
  const [rawTarget, setRawTarget] = useState<string>('story-so-far');
  const [rawBuffer, setRawBuffer] = useState('');
  const [rawDirty, setRawDirty] = useState(false);
  const [savingRaw, setSavingRaw] = useState(false);

  const applyGraph = useCallback((nextData: MemoryGraphData) => {
    setData(nextData);
    const built = buildGraphFromData(nextData);
    setNodes(built.nodes);
    setEdges(built.edges);
  }, [setNodes, setEdges]);

  const loadMemory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await onFetchMemory();
      applyGraph(next);
    } catch (err: any) {
      setError(err?.message || 'Failed to load memory data.');
    } finally {
      setLoading(false);
    }
  }, [onFetchMemory, applyGraph]);

  useEffect(() => {
    loadMemory();
    return () => {
      if (layoutSaveTimerRef.current) clearTimeout(layoutSaveTimerRef.current);
    };
  }, [loadMemory]);

  // Seed raw markdown editor buffer whenever target or data changes
  useEffect(() => {
    if (!data) return;
    if (rawTarget === 'story-so-far') {
      setRawBuffer(data.storySoFar.raw || '');
    } else {
      const chNum = parseInt(rawTarget.replace('ch:', ''), 10);
      const ch = data.chapters.find((c) => c.chapterNum === chNum);
      setRawBuffer(ch?.raw || '');
    }
    setRawDirty(false);
  }, [rawTarget, data]);

  // Seed side drawer fields when selecting a node
  useEffect(() => {
    if (!selected) return;
    if (selected.kind === 'beat') {
      setEditTitle(selected.beat.title || '');
      setEditFacts(selected.beat.facts || '');
      setEditDialogue(selected.beat.dialogue || '');
      setEditSensory(selected.beat.sensory || '');
      setEditEndState(selected.beat.endState || '');
    } else if (selected.kind === 'storySection') {
      setEditTitle(selected.section.title || '');
      setEditFacts(selected.section.facts || '');
      setEditEndState(selected.section.endState || '');
    }
  }, [selected]);

  const handleNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    if (node.type === 'beatNode') {
      setSelected({ kind: 'beat', beat: (node.data as { beat: MemoryBeatNode }).beat });
    } else if (node.type === 'storySection') {
      setSelected({ kind: 'storySection', section: (node.data as { section: MemoryStorySection }).section });
    } else if (node.type === 'chapterNode') {
      setSelected({ kind: 'chapter', chapter: (node.data as { chapter: MemoryChapterNode }).chapter });
    } else if (node.type === 'characterNode') {
      setSelected({ kind: 'character', character: (node.data as { character: MemoryCharacterNode }).character });
    } else if (node.type === 'locationNode') {
      setSelected({ kind: 'location', location: (node.data as { location: MemoryLocationNode }).location });
    } else {
      setSelected(null);
    }
  }, []);

  const persistPositions = useCallback((currentNodes: Node[]) => {
    if (layoutSaveTimerRef.current) clearTimeout(layoutSaveTimerRef.current);
    layoutSaveTimerRef.current = setTimeout(() => {
      const layoutMap: Record<string, { x: number; y: number }> = {};
      for (const n of currentNodes) {
        layoutMap[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
      }
      onSaveLayout({ nodes: layoutMap }).catch(() => {});
    }, 350);
  }, [onSaveLayout]);

  const handleNodeDragStop = useCallback(() => {
    persistPositions(nodes);
  }, [nodes, persistPositions]);

  const handleResetLayout = async () => {
    if (!data) return;
    await onSaveLayout({ nodes: {} }).catch(() => {});
    applyGraph({ ...data, layout: { nodes: {} } });
  };

  const handleSaveSelected = async () => {
    if (!selected) return;
    setSavingNode(true);
    setError(null);
    try {
      if (selected.kind === 'beat') {
        const res = await onSaveBeat({
          chapterNum: selected.beat.chapterNum,
          beatNum: selected.beat.num,
          title: editTitle,
          facts: editFacts,
          dialogue: editDialogue,
          sensory: editSensory,
          endState: editEndState
        });
        applyGraph(res.data);
        const updatedCh = res.data.chapters.find((c) => c.chapterNum === selected.beat.chapterNum);
        const updatedBeat = updatedCh?.beats.find((b) => b.num === selected.beat.num);
        if (updatedBeat) setSelected({ kind: 'beat', beat: updatedBeat });
      } else if (selected.kind === 'storySection') {
        const res = await onSaveStorySection({
          sectionId: selected.section.id,
          title: editTitle,
          facts: editFacts,
          endState: editEndState
        });
        applyGraph(res.data);
        const updatedSec = res.data.storySoFar.sections.find((s) => s.id === selected.section.id);
        if (updatedSec) setSelected({ kind: 'storySection', section: updatedSec });
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to save memory node.');
    } finally {
      setSavingNode(false);
    }
  };

  const handleSaveRaw = async () => {
    setSavingRaw(true);
    setError(null);
    try {
      const isStory = rawTarget === 'story-so-far';
      const chapterNum = isStory ? null : parseInt(rawTarget.replace('ch:', ''), 10);
      const res = await onSaveRaw({
        target: isStory ? 'story-so-far' : 'chapter',
        chapterNum,
        content: rawBuffer
      });
      applyGraph(res.data);
      setRawDirty(false);
    } catch (err: any) {
      setError(err?.message || 'Failed to save raw memory file.');
    } finally {
      setSavingRaw(false);
    }
  };

  const statsLabel = useMemo(() => {
    if (!data) return '';
    const locPart = data.stats.locationCount ? ` · ${data.stats.locationCount} locs` : '';
    return `${data.stats.chapterCount} ch · ${data.stats.beatCount} beats · ${data.stats.characterCount} chars${locPart} · ${data.stats.totalWords.toLocaleString()}w`;
  }, [data]);

  const isEmpty = Boolean(
    data &&
      data.chapters.length === 0 &&
      data.storySoFar.sections.length === 0 &&
      !data.storySoFar.raw.trim()
  );

  return (
    <div className="h-full w-full flex flex-col min-w-0" style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}>
      {/* Toolbar */}
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 shrink-0 flex-wrap"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Database className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
          <span className="text-xs font-semibold">Story Memory</span>
          {statsLabel && (
            <span className="text-[10px] tabular-nums hidden md:inline" style={{ color: 'var(--text-muted)' }}>
              {statsLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div
            className="flex items-center rounded border p-0.5"
            style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}
          >
            <button
              type="button"
              onClick={() => setViewMode('graph')}
              className="px-2 py-0.5 rounded text-[11px] inline-flex items-center gap-1"
              style={{
                background: viewMode === 'graph' ? 'var(--accent-soft)' : 'transparent',
                color: viewMode === 'graph' ? 'var(--accent-hover)' : 'var(--text-muted)'
              }}
            >
              <Network className="w-3 h-3" />
              <span>Mindmap</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('raw')}
              className="px-2 py-0.5 rounded text-[11px] inline-flex items-center gap-1"
              style={{
                background: viewMode === 'raw' ? 'var(--accent-soft)' : 'transparent',
                color: viewMode === 'raw' ? 'var(--accent-hover)' : 'var(--text-muted)'
              }}
            >
              <Code2 className="w-3 h-3" />
              <span>Raw Markdown</span>
            </button>
          </div>

          {viewMode === 'graph' && (
            <button
              type="button"
              onClick={handleResetLayout}
              title="Reset auto-arranged node positions"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              <RotateCcw className="w-3 h-3" />
              <span className="hidden sm:inline">Reset Layout</span>
            </button>
          )}

          <button
            type="button"
            onClick={loadMemory}
            title="Reload memory from disk"
            className="p-1 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div
          className="px-3 py-1.5 border-b text-xs flex items-center justify-between"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.08)' }}
        >
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Content */}
      {loading && !data ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Loading memory graph…</span>
        </div>
      ) : viewMode === 'raw' ? (
        <div className="flex-1 min-h-0 flex flex-col p-3 gap-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <select
              value={rawTarget}
              onChange={(e) => setRawTarget(e.target.value)}
              className="px-2.5 py-1 rounded border text-xs outline-none"
              style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
            >
              <option value="story-so-far">.condensed/story-so-far.md</option>
              {data?.chapters.map((ch) => (
                <option key={ch.chapterNum} value={`ch:${ch.chapterNum}`}>
                  {ch.path} ({ch.title})
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!rawDirty || savingRaw}
              onClick={handleSaveRaw}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium disabled:opacity-45"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Save className="w-3.5 h-3.5" />
              <span>{savingRaw ? 'Saving…' : 'Save Markdown'}</span>
            </button>
          </div>
          <textarea
            value={rawBuffer}
            onChange={(e) => {
              setRawBuffer(e.target.value);
              setRawDirty(true);
            }}
            className="flex-1 min-h-0 w-full p-3 rounded-lg border font-mono text-xs leading-relaxed outline-none resize-none"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          />
        </div>
      ) : isEmpty ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-2">
          <Database className="w-10 h-10 opacity-40" style={{ color: 'var(--success)' }} />
          <div className="text-sm font-semibold">No memory entries yet</div>
          <p className="text-xs max-w-md" style={{ color: 'var(--text-secondary)' }}>
            Condensed continuity memories appear here automatically as you plan and write chapters in the Chapter Wizard or via <code>/plan</code> and <code>/write</code>.
          </p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex overflow-hidden relative">
          {/* Interactive React Flow Mindmap Canvas */}
          <div className="flex-1 min-w-0 h-full">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeClick={handleNodeClick}
              onNodeDragStop={handleNodeDragStop}
              onPaneClick={() => setSelected(null)}
              className={theme === 'quillbot-dark' ? 'dark' : 'light'}
              fitView
              fitViewOptions={{ padding: 0.2 }}
              minZoom={0.25}
              maxZoom={1.75}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} />
              <MiniMap pannable zoomable />
            </ReactFlow>
          </div>

          {/* Side Editor Drawer */}
          {selected && (
            <aside
              className="w-[330px] max-w-[46%] shrink-0 border-l h-full flex flex-col overflow-hidden"
              style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
            >
              <div
                className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
              >
                <div className="min-w-0">
                  <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-muted)' }}>
                    {selected.kind === 'beat'
                      ? `Ch ${selected.beat.chapterNum} · Beat ${selected.beat.num}`
                      : selected.kind === 'storySection'
                        ? 'Story Summary'
                        : selected.kind === 'chapter'
                          ? `Chapter ${selected.chapter.chapterNum}`
                          : selected.kind === 'location'
                            ? 'Location Link'
                            : 'Character Link'}
                  </div>
                  <div className="text-xs font-semibold truncate">
                    {selected.kind === 'beat'
                      ? selected.beat.title
                      : selected.kind === 'storySection'
                        ? selected.section.title
                        : selected.kind === 'chapter'
                          ? selected.chapter.title
                          : selected.kind === 'location'
                            ? `@${selected.location.name}`
                            : `@${selected.character.name}`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="p-1 rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-3.5 space-y-3 text-xs">
                {selected.kind === 'beat' && (
                  <>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Title</span>
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs outline-none focus:border-[var(--accent)]"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Facts &amp; Milestones</span>
                      <textarea
                        rows={4}
                        value={editFacts}
                        onChange={(e) => setEditFacts(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Key Dialogue &amp; Interactions</span>
                      <textarea
                        rows={3}
                        value={editDialogue}
                        onChange={(e) => setEditDialogue(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Sensory &amp; Atmospheric Anchors</span>
                      <textarea
                        rows={3}
                        value={editSensory}
                        onChange={(e) => setEditSensory(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>End State</span>
                      <textarea
                        rows={2}
                        value={editEndState}
                        onChange={(e) => setEditEndState(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    {selected.beat.characters.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Linked Characters</div>
                        <div className="flex flex-wrap gap-1">
                          {selected.beat.characters.map((name) => (
                            <button
                              key={name}
                              type="button"
                              onClick={() => onOpenBibleEntity?.('characters', name)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] hover:bg-[var(--bg-hover)]"
                              style={{ borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
                            >
                              <User className="w-2.5 h-2.5" />
                              <span>@{name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {(selected.beat.locations?.length || 0) > 0 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Linked Locations</div>
                        <div className="flex flex-wrap gap-1">
                          {(selected.beat.locations || []).map((name) => (
                            <button
                              key={name}
                              type="button"
                              onClick={() => onOpenBibleEntity?.('locations', name)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] hover:bg-[var(--bg-hover)]"
                              style={{ borderColor: 'rgba(34, 211, 238, 0.5)', color: 'var(--cyan, #22d3ee)' }}
                            >
                              <MapPin className="w-2.5 h-2.5" />
                              <span>@{name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}

                {selected.kind === 'storySection' && (
                  <>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Heading</span>
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs outline-none focus:border-[var(--accent)]"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Facts &amp; Milestones</span>
                      <textarea
                        rows={7}
                        value={editFacts}
                        onChange={(e) => setEditFacts(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>End State</span>
                      <textarea
                        rows={3}
                        value={editEndState}
                        onChange={(e) => setEditEndState(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                    </label>
                  </>
                )}

                {selected.kind === 'chapter' && (
                  <div className="space-y-3">
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      {selected.chapter.beats.length} condensed beat(s) · {selected.chapter.wordCount} words
                    </div>
                    <div className="space-y-1">
                      {selected.chapter.beats.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          onClick={() => setSelected({ kind: 'beat', beat: b })}
                          className="w-full text-left px-2.5 py-1.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border)' }}
                        >
                          <span className="font-semibold" style={{ color: 'var(--accent-hover)' }}>Beat {b.num}:</span> {b.title}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-col gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setRawTarget(`ch:${selected.chapter.chapterNum}`);
                          setViewMode('raw');
                        }}
                        className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                        style={{ borderColor: 'var(--border-strong)' }}
                      >
                        <Code2 className="w-3.5 h-3.5" />
                        <span>Edit Raw chapter-so-far.md</span>
                      </button>
                      {onOpenFile && (
                        <button
                          type="button"
                          onClick={() => onOpenFile(`project/${selected.chapter.dirName}/chapter.md`)}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-strong)' }}
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>Open chapter.md</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {selected.kind === 'character' && (
                  <div className="space-y-3">
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Appears in {selected.character.linkedBeatIds.length} memory beat(s) across chapter(s) {selected.character.linkedChapterNums.join(', ')}.
                    </div>
                    {onOpenBibleEntity && (
                      <button
                        type="button"
                        onClick={() => onOpenBibleEntity('characters', selected.character.name)}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
                        style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                      >
                        <User className="w-3.5 h-3.5" />
                        <span>Open Character Card</span>
                      </button>
                    )}
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Linked Beats</div>
                      {selected.character.linkedBeatIds.map((bId) => {
                        const found = data?.chapters.flatMap((c) => c.beats).find((b) => b.id === bId);
                        if (!found) return null;
                        return (
                          <button
                            key={bId}
                            type="button"
                            onClick={() => setSelected({ kind: 'beat', beat: found })}
                            className="w-full text-left px-2.5 py-1.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <span className="font-semibold" style={{ color: 'var(--accent-hover)' }}>
                              Ch {found.chapterNum} · Beat {found.num}:
                            </span>{' '}
                            {found.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selected.kind === 'location' && (
                  <div className="space-y-3">
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Featured in {selected.location.linkedBeatIds.length} memory beat(s) across chapter(s) {selected.location.linkedChapterNums.join(', ')}.
                    </div>
                    {onOpenBibleEntity && (
                      <button
                        type="button"
                        onClick={() => onOpenBibleEntity('locations', selected.location.name)}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
                        style={{ background: 'var(--cyan, #22d3ee)', color: '#081018' }}
                      >
                        <MapPin className="w-3.5 h-3.5" />
                        <span>Open Location Card</span>
                      </button>
                    )}
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>Linked Beats</div>
                      {selected.location.linkedBeatIds.map((bId) => {
                        const found = data?.chapters.flatMap((c) => c.beats).find((b) => b.id === bId);
                        if (!found) return null;
                        return (
                          <button
                            key={bId}
                            type="button"
                            onClick={() => setSelected({ kind: 'beat', beat: found })}
                            className="w-full text-left px-2.5 py-1.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <span className="font-semibold" style={{ color: 'var(--cyan, #22d3ee)' }}>
                              Ch {found.chapterNum} · Beat {found.num}:
                            </span>{' '}
                            {found.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {(selected.kind === 'beat' || selected.kind === 'storySection') && (
                <div
                  className="px-3.5 py-2.5 border-t flex items-center justify-end gap-2 shrink-0"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                >
                  <button
                    type="button"
                    disabled={savingNode}
                    onClick={handleSaveSelected}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-50"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{savingNode ? 'Saving…' : 'Save Memory'}</span>
                  </button>
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
