import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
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
  AlertTriangle,
  BookOpen,
  Check,
  Link2,
  Loader2,
  MapPin,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  User,
  X
} from 'lucide-react';
import { DiffLinePreview } from '../editor/DiffLinePreview';
import { TagText } from '../common/TagText';
import type {
  BibleEntityKind,
  BibleRipplePatch,
  StoryBibleGraphData,
  StoryBibleGraphEdge,
  StoryBibleGraphNode,
  StoryBibleNodeKind,
  ThemeMode
} from '../../types/ide';

interface BibleGraphTabProps {
  theme: ThemeMode;
  onFetchGraph: () => Promise<StoryBibleGraphData>;
  onSaveLayout: (layout: { nodes: Record<string, { x: number; y: number }> }) => Promise<unknown>;
  onManageLink: (payload: {
    sourceFilePath: string;
    sourceHeading: string;
    targetName: string;
    relation: string;
    previousRelation?: string;
    mode: 'add' | 'remove' | 'update';
    apply: boolean;
  }) => Promise<{
    filePath?: string;
    patch?: BibleRipplePatch;
    graph?: StoryBibleGraphData;
  }>;
  onOpenBibleEntity: (kind: BibleEntityKind, name: string) => void;
  onOpenFile: (relPath: string) => void;
  onDeleteEntity: (kind: BibleEntityKind, name: string) => Promise<void>;
  onStartOkfTagging: () => void;
}

const KIND_STYLE: Record<StoryBibleNodeKind, { color: string; label: string }> = {
  characters: { color: 'var(--accent)', label: 'Character' },
  locations: { color: 'var(--cyan)', label: 'Location' },
  plot: { color: 'var(--success)', label: 'Plot' },
  lore: { color: '#a78bfa', label: 'World / Lore' },
  custom: { color: 'var(--text-secondary)', label: 'Document' }
};

function EntityNodeIcon({ kind }: { kind: StoryBibleNodeKind }) {
  const color = KIND_STYLE[kind]?.color || 'var(--text-secondary)';
  if (kind === 'characters') return <User className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
  if (kind === 'locations') return <MapPin className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
  if (kind === 'plot') return <BookOpen className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
  return <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
}

function BibleEntityNode({ data, selected }: NodeProps) {
  const node = data.entity as StoryBibleGraphNode;
  const meta = KIND_STYLE[node.kind] || KIND_STYLE.custom;
  return (
    <div
      className="rounded-xl border px-3 py-2.5 shadow-md w-[225px] cursor-pointer transition-all"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: selected ? 'var(--accent)' : meta.color,
        borderWidth: selected ? 2 : 1,
        color: 'var(--text-primary)'
      }}
    >
      <Handle type="target" position={Position.Left} style={{ background: meta.color }} />
      <Handle type="source" position={Position.Right} style={{ background: meta.color }} />
      <div className="flex items-start justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <EntityNodeIcon kind={node.kind} />
          <span className="text-xs font-semibold truncate">{node.name}</span>
        </div>
        <span
          className="text-[9px] px-1.5 py-0.5 rounded-full border shrink-0 uppercase"
          style={{
            borderColor: node.hasLegacyBoilerplate
              ? 'var(--warning, #f59e0b)'
              : node.hasTags
                ? 'var(--success-border)'
                : 'var(--border-strong)',
            color: node.hasLegacyBoilerplate
              ? 'var(--warning, #f59e0b)'
              : node.hasTags
                ? 'var(--success)'
                : 'var(--text-muted)'
          }}
        >
          {node.hasLegacyBoilerplate ? 'legacy' : node.hasTags ? '@tags' : 'untagged'}
        </span>
      </div>
      {node.summary && (
        <div className="text-[10px] mt-1 line-clamp-2 leading-snug" style={{ color: 'var(--text-secondary)' }}>
          <TagText text={node.summary} currentFilePath={node.filePath} />
        </div>
      )}
      <div className="flex items-center justify-between text-[9px] mt-1.5" style={{ color: 'var(--text-muted)' }}>
        <span className="truncate font-mono">{node.tag || `@${node.name}`}</span>
        <span>{node.wordCount}w</span>
      </div>
    </div>
  );
}

const nodeTypes = { bibleEntity: BibleEntityNode };

function computeInitialPositions(nodes: StoryBibleGraphNode[], saved: Record<string, { x: number; y: number }>) {
  const columns: Record<StoryBibleNodeKind, StoryBibleGraphNode[]> = {
    characters: [],
    locations: [],
    plot: [],
    lore: [],
    custom: []
  };
  for (const n of nodes) {
    (columns[n.kind] || columns.custom).push(n);
  }
  const colOrder: StoryBibleNodeKind[] = ['characters', 'locations', 'plot', 'lore', 'custom'];
  const out: Record<string, { x: number; y: number }> = {};
  let colIdx = 0;
  for (const kind of colOrder) {
    const list = columns[kind];
    if (list.length === 0) continue;
    list.forEach((n, rowIdx) => {
      out[n.id] = saved[n.id] || { x: 40 + colIdx * 310, y: 40 + rowIdx * 135 };
    });
    colIdx += 1;
  }
  return out;
}

export function BibleGraphTab({
  theme: _theme,
  onFetchGraph,
  onSaveLayout,
  onManageLink,
  onOpenBibleEntity,
  onOpenFile,
  onDeleteEntity,
  onStartOkfTagging
}: BibleGraphTabProps) {
  const [graph, setGraph] = useState<StoryBibleGraphData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | StoryBibleNodeKind>('all');
  const [edgeMode, setEdgeMode] = useState<'all' | 'explicit'>('all');

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);

  const [showLinkForm, setShowLinkForm] = useState(false);
  const [linkSourceId, setLinkSourceId] = useState('');
  const [linkTargetId, setLinkTargetId] = useState('');
  const [linkRelation, setLinkRelation] = useState('related to');
  const [pendingLinkPreview, setPendingLinkPreview] = useState<{
    mode: 'add' | 'remove' | 'update';
    sourceFilePath: string;
    sourceHeading: string;
    targetName: string;
    relation: string;
    previousRelation?: string;
    patch: BibleRipplePatch;
  } | null>(null);
  const [busyLink, setBusyLink] = useState(false);

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node>([]);
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const positionsRef = useRef<Record<string, { x: number; y: number }>>({});

  const loadGraph = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await onFetchGraph();
      setGraph(data);
      positionsRef.current = { ...(data.layout?.nodes || {}) };
    } catch (err: any) {
      setError(err?.message || 'Failed to load Story Bible graph.');
    } finally {
      setLoading(false);
    }
  }, [onFetchGraph]);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph]);

  const filteredNodes = useMemo(() => {
    if (!graph) return [];
    const q = searchQuery.trim().toLowerCase();
    return graph.nodes.filter((n) => {
      if (kindFilter !== 'all' && n.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.okfId.toLowerCase().includes(q) ||
        n.aliases.some((a) => a.toLowerCase().includes(q)) ||
        n.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [graph, searchQuery, kindFilter]);

  useEffect(() => {
    if (!graph) return;
    const nodeIds = new Set(filteredNodes.map((n) => n.id));
    const initialPos = computeInitialPositions(graph.nodes, positionsRef.current);
    positionsRef.current = { ...initialPos, ...positionsRef.current };

    setRfNodes(
      filteredNodes.map((n) => ({
        id: n.id,
        type: 'bibleEntity',
        position: positionsRef.current[n.id] || { x: 40, y: 40 },
        data: { entity: n },
        selected: n.id === selectedNodeId
      }))
    );

    const visibleEdges = graph.edges.filter((e) => {
      if (edgeMode === 'explicit' && e.sourceKind !== 'explicit') return false;
      return nodeIds.has(e.source) && nodeIds.has(e.target);
    });

    setRfEdges(
      visibleEdges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        label: e.relation,
        animated: false,
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
        style: {
          stroke: e.sourceKind === 'explicit' ? 'var(--accent)' : 'var(--text-muted)',
          strokeWidth: e.id === selectedEdgeId ? 2.5 : e.sourceKind === 'explicit' ? 1.8 : 1.1,
          strokeDasharray: e.sourceKind === 'explicit' ? undefined : '5 4'
        },
        labelStyle: {
          fill: e.sourceKind === 'explicit' ? 'var(--text-primary)' : 'var(--text-muted)',
          fontSize: 10,
          fontWeight: e.sourceKind === 'explicit' ? 600 : 400
        },
        labelBgStyle: {
          fill: 'var(--bg-elevated)',
          fillOpacity: 0.92
        }
      }))
    );
  }, [graph, filteredNodes, edgeMode, selectedNodeId, selectedEdgeId, setRfNodes, setRfEdges]);

  const handleNodeDragStop = useCallback(
    async (_evt: unknown, node: Node) => {
      positionsRef.current[node.id] = { x: Math.round(node.position.x), y: Math.round(node.position.y) };
      try {
        await onSaveLayout({ nodes: positionsRef.current });
      } catch {}
    },
    [onSaveLayout]
  );

  const handleResetLayout = async () => {
    positionsRef.current = {};
    await onSaveLayout({ nodes: {} }).catch(() => {});
    if (graph) {
      positionsRef.current = computeInitialPositions(graph.nodes, {});
      setRfNodes((prev) =>
        prev.map((n) => ({ ...n, position: positionsRef.current[n.id] || n.position }))
      );
    }
  };

  const selectedNode: StoryBibleGraphNode | null = useMemo(
    () => graph?.nodes.find((n) => n.id === selectedNodeId) || null,
    [graph, selectedNodeId]
  );

  const selectedEdge: StoryBibleGraphEdge | null = useMemo(
    () => graph?.edges.find((e) => e.id === selectedEdgeId) || null,
    [graph, selectedEdgeId]
  );

  const previewLinkChange = async (params: {
    mode: 'add' | 'remove' | 'update';
    source: StoryBibleGraphNode;
    targetName: string;
    relation: string;
    previousRelation?: string;
  }) => {
    setBusyLink(true);
    setError(null);
    try {
      const res = await onManageLink({
        sourceFilePath: params.source.filePath,
        sourceHeading: params.source.name,
        targetName: params.targetName,
        relation: params.relation,
        previousRelation: params.previousRelation,
        mode: params.mode,
        apply: false
      });
      if (res.patch) {
        setPendingLinkPreview({
          mode: params.mode,
          sourceFilePath: params.source.filePath,
          sourceHeading: params.source.name,
          targetName: params.targetName,
          relation: params.relation,
          previousRelation: params.previousRelation,
          patch: res.patch
        });
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to preview link change.');
    } finally {
      setBusyLink(false);
    }
  };

  const applyPendingLink = async () => {
    if (!pendingLinkPreview) return;
    setBusyLink(true);
    setError(null);
    try {
      const res = await onManageLink({
        sourceFilePath: pendingLinkPreview.sourceFilePath,
        sourceHeading: pendingLinkPreview.sourceHeading,
        targetName: pendingLinkPreview.targetName,
        relation: pendingLinkPreview.relation,
        previousRelation: pendingLinkPreview.previousRelation,
        mode: pendingLinkPreview.mode,
        apply: true
      });
      if (res.graph) setGraph(res.graph);
      setPendingLinkPreview(null);
      setShowLinkForm(false);
    } catch (err: any) {
      setError(err?.message || 'Failed to apply link change.');
    } finally {
      setBusyLink(false);
    }
  };

  const nodeById = useMemo(() => new Map((graph?.nodes || []).map((n) => [n.id, n])), [graph]);

  return (
    <div className="h-full w-full flex flex-col min-w-0" style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}>
      {/* Toolbar */}
      <div
        className="px-3.5 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 flex-wrap">
          <Network className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="text-xs font-semibold">Story Bible Graph</span>
          {graph && (
            <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {graph.stats.nodeCount} nodes · {graph.stats.explicitEdgeCount} explicit · {graph.stats.inferredEdgeCount} inferred
            </span>
          )}
          <div className="relative">
            <Search className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 opacity-50" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter entities…"
              className="pl-6 pr-2 py-1 rounded-md border text-[11px] outline-none w-36 focus:border-[var(--accent)]"
              style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
          </div>
          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as 'all' | StoryBibleNodeKind)}
            className="px-2 py-1 rounded-md border text-[11px] outline-none"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All Types</option>
            <option value="characters">Characters</option>
            <option value="locations">Locations</option>
            <option value="plot">Plot</option>
            <option value="lore">World / Lore</option>
            <option value="custom">Custom</option>
          </select>
          <select
            value={edgeMode}
            onChange={(e) => setEdgeMode(e.target.value as 'all' | 'explicit')}
            className="px-2 py-1 rounded-md border text-[11px] outline-none"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="all">All Links</option>
            <option value="explicit">Explicit [[Links]] Only</option>
          </select>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => {
              const first = graph?.nodes[0]?.id || '';
              const second = graph?.nodes[1]?.id || first;
              setLinkSourceId(selectedNodeId || first);
              setLinkTargetId(second !== (selectedNodeId || first) ? second : '');
              setLinkRelation('related to');
              setShowLinkForm((v) => !v);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--cyan)' }}
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>Add Link</span>
          </button>
          <button
            type="button"
            onClick={onStartOkfTagging}
            title="Opt-in: convert legacy OKF/[[...]] headers and plain mentions to inline @tags one file at a time"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Convert to @tags{graph?.stats.untaggedCount ? ` (${graph.stats.untaggedCount})` : ''}</span>
          </button>
          <button
            type="button"
            onClick={handleResetLayout}
            title="Reset node layout"
            className="p-1.5 rounded-md border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void loadGraph()}
            title="Refresh graph"
            className="p-1.5 rounded-md border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Add Link Quick Form */}
      {showLinkForm && graph && (
        <div
          className="px-4 py-2 border-b flex flex-wrap items-center gap-2 text-xs shrink-0"
          style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
        >
          <select
            value={linkSourceId}
            onChange={(e) => setLinkSourceId(e.target.value)}
            className="px-2 py-1 rounded border text-[11px]"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          >
            {graph.nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
          </select>
          <input
            type="text"
            value={linkRelation}
            onChange={(e) => setLinkRelation(e.target.value)}
            placeholder="relation (e.g. travels with)"
            className="px-2 py-1 rounded border text-[11px] w-44"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          />
          <select
            value={linkTargetId}
            onChange={(e) => setLinkTargetId(e.target.value)}
            className="px-2 py-1 rounded border text-[11px]"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          >
            <option value="">Select target…</option>
            {graph.nodes.filter((n) => n.id !== linkSourceId).map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
          </select>
          <button
            type="button"
            disabled={busyLink || !linkSourceId || !linkTargetId || !linkRelation.trim()}
            onClick={() => {
              const src = nodeById.get(linkSourceId);
              const tgt = nodeById.get(linkTargetId);
              if (src && tgt) {
                void previewLinkChange({ mode: 'add', source: src, targetName: tgt.name, relation: linkRelation.trim() });
              }
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold disabled:opacity-50"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Plus className="w-3 h-3" />
            <span>Preview Diff</span>
          </button>
          <button type="button" onClick={() => setShowLinkForm(false)} className="ml-auto p-1 opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Pending Red/Green Link Patch Confirmation */}
      {pendingLinkPreview && (
        <div
          className="px-4 py-2.5 border-b space-y-2 text-xs shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">
              Review patch to <code>{pendingLinkPreview.sourceFilePath}</code> (## {pendingLinkPreview.sourceHeading})
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPendingLinkPreview(null)}
                className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyLink}
                onClick={applyPendingLink}
                className="inline-flex items-center gap-1 px-3 py-1 rounded text-[11px] font-semibold"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <Check className="w-3 h-3" />
                <span>Apply Patch</span>
              </button>
            </div>
          </div>
          <DiffLinePreview
            before={pendingLinkPreview.patch.previewBefore}
            after={pendingLinkPreview.patch.previewAfter}
            operation={pendingLinkPreview.patch.operation}
          />
        </div>
      )}

      {error && (
        <div className="px-4 py-2 text-xs border-b flex items-center gap-2" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Canvas + Inspector */}
      <div className="flex-1 min-h-0 flex relative">
        <div className="flex-1 min-w-0 h-full">
          {loading && !graph ? (
            <div className="h-full flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Building Story Bible graph…</span>
            </div>
          ) : (
            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeDragStop={handleNodeDragStop}
              onNodeClick={(_e, n) => {
                setSelectedNodeId(n.id);
                setSelectedEdgeId(null);
              }}
              onEdgeClick={(_e, e) => {
                setSelectedEdgeId(e.id);
                setSelectedNodeId(null);
              }}
              onPaneClick={() => {
                setSelectedNodeId(null);
                setSelectedEdgeId(null);
              }}
              fitView
            >
              <Background gap={22} size={1} />
              <MiniMap zoomable pannable />
              <Controls />
            </ReactFlow>
          )}
        </div>

        {/* Side Inspector Drawer */}
        {(selectedNode || selectedEdge || (graph?.unresolvedLinks.length || 0) > 0) && (
          <div
            className="w-72 border-l p-3.5 overflow-y-auto space-y-3 text-xs shrink-0"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
          >
            {selectedNode && (
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <EntityNodeIcon kind={selectedNode.kind} />
                    <span className="font-semibold truncate">{selectedNode.name}</span>
                  </div>
                  <button type="button" onClick={() => setSelectedNodeId(null)} className="opacity-60 hover:opacity-100">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-[11px] space-y-1" style={{ color: 'var(--text-secondary)' }}>
                  <div>Tag: <code className="text-[10px] px-1 py-0.5 rounded" style={{ background: 'var(--accent-soft)', color: 'var(--accent-hover)' }}>{selectedNode.tag || `@${selectedNode.name}`}</code></div>
                  <div>File: <code className="text-[10px]">{selectedNode.filePath}{selectedNode.startLine ? `#${selectedNode.startLine}` : ''}</code></div>
                  {selectedNode.aliases.length > 0 && <div>Aliases: {selectedNode.aliases.join(', ')}</div>}
                  {selectedNode.tags.length > 0 && <div>Tags: {selectedNode.tags.join(', ')}</div>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedNode.kind === 'characters' || selectedNode.kind === 'locations') {
                        onOpenBibleEntity(selectedNode.kind, selectedNode.name);
                      } else {
                        onOpenFile(selectedNode.filePath);
                      }
                    }}
                    className="px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-strong)' }}
                  >
                    Open Entry
                  </button>
                  {(selectedNode.kind === 'characters' || selectedNode.kind === 'locations') && (
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Delete "${selectedNode.name}" from ${selectedNode.filePath}?\nA backup will be saved first, and you'll be offered cleanup review.`)) {
                          void onDeleteEntity(selectedNode.kind as BibleEntityKind, selectedNode.name).then(() => {
                            setSelectedNodeId(null);
                            void loadGraph();
                          });
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>

                {/* Outgoing Links */}
                <div className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--border)' }}>
                  <div className="font-semibold text-[11px]">Outgoing Links</div>
                  {(graph?.edges || []).filter((e) => e.source === selectedNode.id).length === 0 ? (
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>None yet.</div>
                  ) : (
                    (graph?.edges || [])
                      .filter((e) => e.source === selectedNode.id)
                      .map((e) => {
                        const tgt = nodeById.get(e.target);
                        if (!tgt) return null;
                        return (
                          <div
                            key={e.id}
                            className="flex items-center justify-between gap-1 px-2 py-1 rounded border text-[11px]"
                            style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
                          >
                            <span className="truncate">
                              <em>{e.relation}</em> → <strong>{tgt.name}</strong>
                            </span>
                            {e.sourceKind === 'explicit' && (
                              <button
                                type="button"
                                title="Remove link (shows red/green diff)"
                                onClick={() =>
                                  void previewLinkChange({
                                    mode: 'remove',
                                    source: selectedNode,
                                    targetName: tgt.name,
                                    relation: e.relation,
                                    previousRelation: e.relation
                                  })
                                }
                                className="p-0.5 hover:text-red-400"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        );
                      })
                  )}
                </div>
              </div>
            )}

            {selectedEdge && !selectedNode && (
              <div className="space-y-2">
                <div className="font-semibold">Selected Relationship</div>
                <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <strong>{nodeById.get(selectedEdge.source)?.name}</strong> → <em>{selectedEdge.relation}</em> →{' '}
                  <strong>{nodeById.get(selectedEdge.target)?.name}</strong>
                </div>
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  Type: {selectedEdge.sourceKind === 'explicit' ? 'Inline @tag relation' : 'Inferred text mention'}
                </div>
                {selectedEdge.sourceKind === 'explicit' && (
                  <button
                    type="button"
                    onClick={() => {
                      const src = nodeById.get(selectedEdge.source);
                      const tgt = nodeById.get(selectedEdge.target);
                      if (src && tgt) {
                        void previewLinkChange({
                          mode: 'remove',
                          source: src,
                          targetName: tgt.name,
                          relation: selectedEdge.relation,
                          previousRelation: selectedEdge.relation
                        });
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px]"
                    style={{ borderColor: 'var(--danger-border)', color: 'var(--danger)' }}
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Remove Link</span>
                  </button>
                )}
              </div>
            )}

            {(graph?.unresolvedLinks.length || 0) > 0 && (
              <div
                className="rounded-lg border p-2.5 space-y-1 text-[11px]"
                style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
              >
                <div className="font-semibold flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Unresolved Links ({graph!.unresolvedLinks.length})</span>
                </div>
                {graph!.unresolvedLinks.slice(0, 6).map((ul, i) => (
                  <div key={i}>
                    • {ul.sourceName} → <code>[[{ul.rawTarget}|{ul.relation}]]</code>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
