import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  FileDiff,
  GitBranch,
  Loader2,
  MapPin,
  SkipForward,
  StopCircle,
  UserPlus,
  X
} from 'lucide-react';
import { DiffMergeView } from '../editor/DiffMergeView';
import { DiffLinePreview } from '../editor/DiffLinePreview';
import type {
  BibleEntityKind,
  BibleRippleApplyResult,
  BibleRippleCandidate,
  BibleRippleDiscoveredEntity,
  BibleRippleMode,
  BibleRipplePatch,
  BibleRippleProposal,
  ChapterRefWarning,
  ThemeMode
} from '../../types/ide';

export interface BibleRippleModalProps {
  mode?: BibleRippleMode;
  trigger: {
    kind: BibleEntityKind;
    name: string;
    filePath: string;
    content: string;
    deletedId?: string;
    deletedAliases?: string[];
    deletedLineRange?: { startLine: number; endLine: number } | null;
  };
  depth: number;
  maxDepth?: number;
  visitedKeys: string[];
  theme: ThemeMode;
  onScan: (payload: {
    mode?: BibleRippleMode;
    kind: BibleEntityKind;
    name: string;
    content: string;
    deletedId?: string;
    deletedAliases?: string[];
    deletedLineRange?: { startLine: number; endLine: number } | null;
  }) => Promise<{ candidates: BibleRippleCandidate[]; chapterWarnings?: ChapterRefWarning[] }>;
  onPropose: (
    payload: {
      mode?: BibleRippleMode;
      triggerKind: BibleEntityKind;
      triggerName: string;
      triggerContent: string;
      deletedId?: string;
      deletedAliases?: string[];
      deletedLineRange?: { startLine: number; endLine: number } | null;
      targetFilePath: string;
      matchedSections?: string[];
    },
    onProgress?: (evt: { type: string; message?: string; remaining?: number; total?: number; reason?: string }) => void,
    signal?: AbortSignal
  ) => Promise<BibleRippleProposal>;
  onApply: (payload: {
    mode?: BibleRippleMode;
    targetFilePath: string;
    expectedMtimeMs?: number | null;
    patches: BibleRipplePatch[];
    selectedPatchIds: string[];
    manualContent?: string | null;
    excludedHeading?: string;
    triggerKind: BibleEntityKind;
    triggerName: string;
    visitedKeys: string[];
  }) => Promise<BibleRippleApplyResult>;
  onDismissEntity: (kind: BibleEntityKind, name: string) => Promise<void>;
  onQuickAddDiscovered: (entity: BibleRippleDiscoveredEntity, nextDepth: number, nextVisitedKeys: string[]) => void;
  onClose: (summary?: { appliedFiles: string[]; skippedFiles: string[] }) => void;
}

type ModalStep = 'opt_in' | 'scanning' | 'select_files' | 'proposing' | 'review_file' | 'recursive_prompt' | 'summary';

function previewSelectedPatches(original: string, patches: BibleRipplePatch[], selectedIds: string[]): string {
  const selectedSet = new Set(selectedIds);
  let text = String(original || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lf = text.replace(/\r\n/g, '\n');

  for (const p of patches) {
    if (!p.valid || !selectedSet.has(p.id)) continue;
    const op = p.operation;
    const headingClean = p.targetHeading.replace(/^#+\s*/, '').trim();
    if (op === 'append_section') {
      const body = p.after.replace(new RegExp(`^#{1,4}\\s+${headingClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n+`, 'i'), '').trim();
      lf = `${lf.trimEnd()}\n\n## ${headingClean}\n${body}\n`;
      continue;
    }

    const escapedHeading = headingClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const secRe = new RegExp(`(^#{1,4}\\s+${escapedHeading}\\s*$)([\\s\\S]*?)(?=\\n#{1,3}\\s+|$)`, 'im');
    const match = lf.match(secRe);
    if (!match || match.index === undefined) continue;

    const fullSec = match[0];
    const secStart = match.index;
    const secEnd = secStart + fullSec.length;

    if (op === 'remove_line' && p.before) {
      const cleanBefore = p.before.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const rel = fullSec.indexOf(cleanBefore);
      if (rel !== -1) {
        let s = secStart + rel;
        let e = s + cleanBefore.length;
        if (lf[e] === '\n') e += 1;
        else if (s > 0 && lf[s - 1] === '\n') s -= 1;
        lf = `${lf.slice(0, s)}${lf.slice(e)}`;
      }
      continue;
    }

    if (op === 'replace_line' && p.before) {
      const cleanBefore = p.before.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const cleanAfter = p.after.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const rel = fullSec.indexOf(cleanBefore);
      if (rel !== -1) {
        const replaced = `${fullSec.slice(0, rel)}${cleanAfter}${fullSec.slice(rel + cleanBefore.length)}`;
        lf = `${lf.slice(0, secStart)}${replaced}${lf.slice(secEnd)}`;
      }
    } else if (op === 'insert_after' && p.before) {
      const cleanBefore = p.before.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const cleanAfter = p.after.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '');
      const rel = fullSec.indexOf(cleanBefore);
      if (rel !== -1) {
        const pos = rel + cleanBefore.length;
        const replaced = `${fullSec.slice(0, pos)}\n${cleanAfter}${fullSec.slice(pos)}`;
        lf = `${lf.slice(0, secStart)}${replaced}${lf.slice(secEnd)}`;
      }
    } else if (op === 'append_bullet') {
      const rawAfter = p.after.replace(/\r\n/g, '\n').trim();
      const bullet = /^[-*]\s+/.test(rawAfter) ? rawAfter : `- ${rawAfter}`;
      const cleanBefore = (p.before || '').replace(/\r\n/g, '\n').trim();
      if (cleanBefore) {
        const rel = fullSec.indexOf(cleanBefore);
        if (rel !== -1) {
          const pos = rel + cleanBefore.length;
          const replaced = `${fullSec.slice(0, pos)}\n${bullet}${fullSec.slice(pos)}`;
          lf = `${lf.slice(0, secStart)}${replaced}${lf.slice(secEnd)}`;
          continue;
        }
      }
      const trimmedEnd = fullSec.trimEnd();
      lf = `${lf.slice(0, secStart)}${trimmedEnd}\n${bullet}${lf.slice(secEnd)}`;
    }
  }

  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

export function BibleRippleModal({
  mode = 'add',
  trigger,
  depth,
  maxDepth = 3,
  visitedKeys,
  theme,
  onScan,
  onPropose,
  onApply,
  onDismissEntity,
  onQuickAddDiscovered,
  onClose
}: BibleRippleModalProps) {
  const isDeleteMode = mode === 'delete';
  const isOkfTagMode = mode === 'at_tag' || mode === 'okf_tag';
  const [step, setStep] = useState<ModalStep>('opt_in');
  const [candidates, setCandidates] = useState<BibleRippleCandidate[]>([]);
  const [chapterWarnings, setChapterWarnings] = useState<ChapterRefWarning[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [queue, setQueue] = useState<BibleRippleCandidate[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);

  const [proposal, setProposal] = useState<BibleRippleProposal | null>(null);
  const [selectedPatchIds, setSelectedPatchIds] = useState<string[]>([]);
  const [showDiffEdit, setShowDiffEdit] = useState(false);
  const [manualBuffer, setManualBuffer] = useState('');
  const [manualEdited, setManualEdited] = useState(false);

  const [statusMessage, setStatusMessage] = useState('');
  const [cooldown, setCooldown] = useState<{ remaining: number; total: number; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [appliedFiles, setAppliedFiles] = useState<string[]>([]);
  const [skippedFiles, setSkippedFiles] = useState<string[]>([]);
  const [rejectedTotal, setRejectedTotal] = useState(0);
  const [discovered, setDiscovered] = useState<BibleRippleDiscoveredEntity[]>([]);
  const [resolvedDiscoveredKeys, setResolvedDiscoveredKeys] = useState<string[]>([]);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const currentCandidate = queue[queueIndex] || null;

  const computedPreview = useMemo(() => {
    if (!proposal) return '';
    return previewSelectedPatches(proposal.originalContent, proposal.validPatches, selectedPatchIds);
  }, [proposal, selectedPatchIds]);

  const activeModified = manualEdited ? manualBuffer : computedPreview;

  useEffect(() => {
    if (proposal && !manualEdited) {
      setManualBuffer(computedPreview);
    }
  }, [proposal, computedPreview, manualEdited]);

  const finishOrRecurse = useCallback(
    (nextDiscovered: BibleRippleDiscoveredEntity[]) => {
      if (isDeleteMode || isOkfTagMode) {
        setStep('summary');
        return;
      }
      const remaining = nextDiscovered.filter(
        (d) => !visitedKeys.includes(d.key) && !resolvedDiscoveredKeys.includes(d.key)
      );
      if (depth < maxDepth && remaining.length > 0) {
        setStep('recursive_prompt');
      } else {
        setStep('summary');
      }
    },
    [depth, maxDepth, visitedKeys, resolvedDiscoveredKeys, isDeleteMode, isOkfTagMode]
  );

  const inspectFileAt = useCallback(
    async (targetQueue: BibleRippleCandidate[], idx: number, accDiscovered: BibleRippleDiscoveredEntity[]) => {
      if (idx >= targetQueue.length) {
        finishOrRecurse(accDiscovered);
        return;
      }

      const cand = targetQueue[idx];
      setQueueIndex(idx);
      setStep('proposing');
      setError(null);
      setCooldown(null);
      setStatusMessage(`Inspecting ${cand.filePath} for targeted updates…`);
      setProposal(null);
      setShowDiffEdit(false);
      setManualEdited(false);

      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      try {
        const res = await onPropose(
          {
            mode,
            triggerKind: trigger.kind,
            triggerName: trigger.name,
            triggerContent: trigger.content,
            deletedId: trigger.deletedId,
            deletedAliases: trigger.deletedAliases,
            deletedLineRange: trigger.deletedLineRange ?? null,
            targetFilePath: cand.filePath,
            matchedSections: cand.matchedSections
          },
          (evt) => {
            if (evt.type === 'waiting') {
              setCooldown({
                remaining: Number(evt.remaining) || 0,
                total: Number(evt.total) || 0,
                message: evt.message || `Waiting ${evt.remaining}s for rate-limit buffer…`
              });
            } else if (evt.type === 'status' && evt.message) {
              setCooldown(null);
              setStatusMessage(evt.message);
            }
          },
          ctrl.signal
        );
        setCooldown(null);
        setProposal(res);
        setSelectedPatchIds(res.validPatches.map((p) => p.id));
        setRejectedTotal((prev) => prev + res.rejectedPatches.length);
        setStep('review_file');
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        setCooldown(null);
        setError(err?.message || `Failed to inspect ${cand.filePath}.`);
        setStep('review_file');
      }
    },
    [onPropose, trigger, finishOrRecurse]
  );

  const handleStartScan = async () => {
    setStep('scanning');
    setError(null);
    try {
      const res = await onScan({
        mode,
        kind: trigger.kind,
        name: trigger.name,
        content: trigger.content,
        deletedId: trigger.deletedId,
        deletedAliases: trigger.deletedAliases,
        deletedLineRange: trigger.deletedLineRange ?? null
      });
      setCandidates(res.candidates);
      setChapterWarnings(Array.isArray(res.chapterWarnings) ? res.chapterWarnings : []);
      const defaults = res.candidates.filter((c) => c.defaultSelected).map((c) => c.filePath);
      setSelectedFiles(defaults.length > 0 ? defaults : res.candidates.slice(0, 1).map((c) => c.filePath));
      setStep('select_files');
    } catch (err: any) {
      setError(err?.message || 'Failed to scan related Story Bible files.');
      setStep('opt_in');
    }
  };

  const handleBeginQueue = async () => {
    const picked = candidates.filter((c) => selectedFiles.includes(c.filePath));
    if (picked.length === 0) return;
    setQueue(picked);
    await inspectFileAt(picked, 0, discovered);
  };

  const handleApplyCurrent = async () => {
    if (!proposal || !currentCandidate) return;
    setBusy(true);
    setError(null);
    try {
      const res = await onApply({
        mode,
        targetFilePath: proposal.targetFilePath,
        expectedMtimeMs: proposal.mtimeMs,
        patches: proposal.validPatches,
        selectedPatchIds,
        manualContent: manualEdited ? manualBuffer : null,
        excludedHeading: proposal.excludedHeading,
        triggerKind: trigger.kind,
        triggerName: trigger.name,
        visitedKeys
      });

      const nextDiscovered = [...discovered];
      for (const ne of res.newEntities || []) {
        if (!visitedKeys.includes(ne.key) && !nextDiscovered.some((d) => d.key === ne.key)) {
          nextDiscovered.push(ne);
        }
      }
      setDiscovered(nextDiscovered);

      if (res.changed) {
        setAppliedFiles((prev) => [...prev, res.filePath]);
      } else {
        setSkippedFiles((prev) => [...prev, currentCandidate.filePath]);
      }
      await inspectFileAt(queue, queueIndex + 1, nextDiscovered);
    } catch (err: any) {
      setError(err?.message || 'Failed to apply patches.');
    } finally {
      setBusy(false);
    }
  };

  const handleSkipCurrent = async () => {
    abortRef.current?.abort();
    if (currentCandidate) {
      setSkippedFiles((prev) => [...prev, currentCandidate.filePath]);
    }
    await inspectFileAt(queue, queueIndex + 1, discovered);
  };

  const handleStopRemaining = () => {
    abortRef.current?.abort();
    finishOrRecurse(discovered);
  };

  const handleDismissDiscovered = async (ent: BibleRippleDiscoveredEntity) => {
    setBusy(true);
    try {
      await onDismissEntity(ent.kind, ent.name);
      setResolvedDiscoveredKeys((prev) => [...prev, ent.key]);
    } finally {
      setBusy(false);
    }
  };

  const remainingDiscovered = discovered.filter(
    (d) => !visitedKeys.includes(d.key) && !resolvedDiscoveredKeys.includes(d.key)
  );

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div
        className="w-full max-w-3xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <GitBranch className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold truncate">
                  {isDeleteMode
                    ? `Delete Cleanup Ripple — ${trigger.name}`
                    : isOkfTagMode
                      ? 'Convert Story Bible to Inline @tags'
                      : `Story Bible Ripple Updates — ${trigger.name}`}
                </h3>
                {depth > 0 && (
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full border shrink-0"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--accent-hover)' }}
                  >
                    Hop {depth}/{maxDepth}
                  </span>
                )}
              </div>
              <p className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                Opt-in, anchor-verified section patches · 1 file reviewed at a time
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              abortRef.current?.abort();
              onClose({ appliedFiles, skippedFiles });
            }}
            className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close Story Bible ripple modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs flex-1 min-h-0">
          {error && (
            <div
              className="rounded-lg border px-3 py-2 text-xs flex items-start gap-2"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.08)' }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {step === 'opt_in' && (
            <div className="space-y-4 py-2">
              <div
                className="rounded-xl border p-4 space-y-2"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
              >
                <div className="font-semibold text-sm">
                  {isDeleteMode
                    ? `Deleted “${trigger.name}” from ${trigger.filePath}`
                    : isOkfTagMode
                      ? 'Convert legacy OKF/[[...]] metadata and plain mentions to inline @tags'
                      : <>Saved “{trigger.name}” to <code>{trigger.filePath}</code></>}
                </div>
                <p style={{ color: 'var(--text-secondary)' }}>
                  {isDeleteMode
                    ? 'Would you like Quillbot to check related Story Bible files for dangling links and references (and check chapter plans/manuscripts read-only)?'
                    : isOkfTagMode
                      ? 'Deterministically removes - **OKF:** / - **Links:** / [[...]] boilerplate lines and weaves clickable @Name / @[Multi Word] tags directly into existing sentences without altering canon facts.'
                      : <>Would you like Quillbot to check related Story Bible files (other characters, locations, <code>plot-overview.md</code>, <code>world-and-lore.md</code>, and custom Paid-tier files excluding <code>references/</code>) for targeted updates?</>}
                </p>
                <ul className="list-disc pl-5 space-y-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  <li>Stage 1 uses <strong>0 Groq tokens</strong> to find candidate files and let you choose which to inspect.</li>
                  <li>Stage 2 checks <strong>one file at a time</strong> with full rate-limit cooldown handling.</li>
                  <li>No file is ever regenerated whole or saved without your review.</li>
                </ul>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onClose({ appliedFiles, skippedFiles })}
                  className="px-3.5 py-2 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  Done (No Updates)
                </button>
                <button
                  type="button"
                  onClick={handleStartScan}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg font-semibold"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <GitBranch className="w-3.5 h-3.5" />
                  <span>Check Related Files</span>
                </button>
              </div>
            </div>
          )}

          {step === 'scanning' && (
            <div className="py-12 text-center space-y-2.5">
              <Loader2 className="w-6 h-6 animate-spin mx-auto" style={{ color: 'var(--accent-hover)' }} />
              <div className="font-medium">Scanning Story Bible canon for related sections (0 Groq tokens)…</div>
            </div>
          )}

          {step === 'select_files' && (
            <div className="space-y-3.5">
              {isDeleteMode && chapterWarnings.length > 0 && (
                <div
                  className="rounded-xl border p-3 space-y-1.5 text-[11px]"
                  style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Read-only warning: chapter plans / manuscripts still reference “{trigger.name}”</span>
                  </div>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {chapterWarnings.map((w) => (
                      <div key={w.filePath}>
                        • <code>{w.filePath}</code> ({w.matchCount} mention{w.matchCount === 1 ? '' : 's'}
                        {w.beatNums.length > 0 ? `, Beat ${w.beatNums.join(', ')}` : ''}) — “{w.snippet}”
                      </div>
                    ))}
                  </div>
                  <div className="text-[10px] opacity-80">
                    Manuscript &amp; plan files are never auto-modified on delete.
                  </div>
                </div>
              )}

              <div>
                <div className="font-semibold text-sm">
                  {candidates.length === 0 ? 'No matching Story Bible files found' : 'Select Files to Inspect'}
                </div>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Only the files you check will use a small 20B LLM call, reviewed sequentially one at a time.
                </p>
              </div>
              <div className="space-y-2">
                {candidates.map((c) => {
                  const checked = selectedFiles.includes(c.filePath);
                  return (
                    <label
                      key={c.filePath}
                      className="flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={{
                        background: checked ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                        borderColor: checked ? 'var(--accent)' : 'var(--border)'
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedFiles((prev) =>
                            prev.includes(c.filePath) ? prev.filter((p) => p !== c.filePath) : [...prev, c.filePath]
                          )
                        }
                        className="mt-0.5"
                        style={{ accentColor: 'var(--accent)' }}
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <code className="font-semibold">{c.filePath}</code>
                          {c.defaultSelected && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-full border shrink-0"
                              style={{ borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
                            >
                              Recommended
                            </span>
                          )}
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          {c.reason}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
              <div className="pt-2 border-t flex items-center justify-end gap-2" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={() => onClose({ appliedFiles, skippedFiles })}
                  className="px-3.5 py-2 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  Skip All
                </button>
                <button
                  type="button"
                  disabled={selectedFiles.length === 0}
                  onClick={handleBeginQueue}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg font-semibold disabled:opacity-50"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <span>Start Review ({selectedFiles.length} file{selectedFiles.length === 1 ? '' : 's'})</span>
                </button>
              </div>
            </div>
          )}

          {step === 'proposing' && currentCandidate && (
            <div className="py-12 text-center space-y-3">
              <Loader2 className="w-7 h-7 animate-spin mx-auto" style={{ color: 'var(--cyan)' }} />
              <div className="font-semibold">
                File {queueIndex + 1} of {queue.length}: <code>{currentCandidate.filePath}</code>
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {statusMessage}
              </div>
              {cooldown && cooldown.remaining > 0 && (
                <div
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border text-[11px]"
                  style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                >
                  <Clock className="w-3.5 h-3.5 animate-pulse" />
                  <span>{cooldown.message}</span>
                </div>
              )}
              <div className="pt-3">
                <button
                  type="button"
                  onClick={handleStopRemaining}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border text-[11px] hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  <span>Stop Remaining</span>
                </button>
              </div>
            </div>
          )}

          {step === 'review_file' && currentCandidate && (
            <div className="space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className="text-[10px] font-semibold px-2 py-0.5 rounded-full border"
                    style={{ borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
                  >
                    File {queueIndex + 1} of {queue.length}
                  </span>
                  <code className="font-semibold">{currentCandidate.filePath}</code>
                </div>
                {proposal && proposal.validPatches.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowDiffEdit((v) => !v)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--cyan)' }}
                  >
                    <FileDiff className="w-3.5 h-3.5" />
                    <span>{showDiffEdit ? 'Show Patch Hunks' : 'View / Edit Diff'}</span>
                  </button>
                )}
              </div>

              {proposal && proposal.rejectedPatches.length > 0 && (
                <div
                  className="rounded-lg border p-2.5 space-y-1 text-[11px]"
                  style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                >
                  <div className="font-semibold">
                    {proposal.rejectedPatches.length} proposed patch(es) rejected by anchor verification:
                  </div>
                  {proposal.rejectedPatches.map((rp) => (
                    <div key={rp.id}>
                      • <strong>{rp.operation}</strong> in <code>{rp.targetHeading}</code>: {rp.rejectReason}
                    </div>
                  ))}
                </div>
              )}

              {!proposal || proposal.validPatches.length === 0 ? (
                <div
                  className="rounded-xl border p-6 text-center space-y-1"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                >
                  <CheckCircle2 className="w-6 h-6 mx-auto opacity-70" style={{ color: 'var(--success)' }} />
                  <div className="font-medium">No valid targeted updates needed for this file.</div>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Skip to continue to the next selected Story Bible file.
                  </p>
                </div>
              ) : showDiffEdit ? (
                <div className="h-[340px] rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border-strong)' }}>
                  <DiffMergeView
                    original={proposal.originalContent}
                    modified={activeModified}
                    theme={theme}
                    editableModified={true}
                    onChangeModified={(nextVal) => {
                      setManualEdited(true);
                      setManualBuffer(nextVal);
                    }}
                  />
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    <span>
                      Select patch hunks to apply ({selectedPatchIds.length}/{proposal.validPatches.length}):
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setManualEdited(false);
                          setSelectedPatchIds(proposal.validPatches.map((p) => p.id));
                        }}
                        className="underline"
                      >
                        All
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setManualEdited(false);
                          setSelectedPatchIds([]);
                        }}
                        className="underline opacity-80"
                      >
                        None
                      </button>
                    </div>
                  </div>
                  {proposal.validPatches.map((p) => {
                    const checked = selectedPatchIds.includes(p.id);
                    return (
                      <label
                        key={p.id}
                        className="block rounded-xl border p-3 cursor-pointer space-y-1.5"
                        style={{
                          background: checked ? 'var(--bg-elevated)' : 'var(--bg-panel)',
                          borderColor: checked ? 'var(--accent)' : 'var(--border)',
                          opacity: checked ? 1 : 0.65
                        }}
                      >
                        <div className="flex items-start gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setManualEdited(false);
                              setSelectedPatchIds((prev) =>
                                prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                              );
                            }}
                            className="mt-0.5"
                            style={{ accentColor: 'var(--accent)' }}
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded border"
                                style={{ borderColor: 'var(--border-strong)', color: 'var(--cyan)' }}
                              >
                                {p.operation}
                              </span>
                              <span className="font-semibold">## {p.targetHeading}</span>
                            </div>
                            {p.rationale && (
                              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                                {p.rationale}
                              </div>
                            )}
                            <DiffLinePreview
                              before={p.previewBefore}
                              after={p.previewAfter}
                              operation={p.operation}
                            />
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="pt-2 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={handleStopRemaining}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
                >
                  <StopCircle className="w-3.5 h-3.5" />
                  <span>Stop Remaining</span>
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleSkipCurrent}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                  >
                    <SkipForward className="w-3.5 h-3.5" />
                    <span>Skip File</span>
                  </button>
                  {proposal && proposal.validPatches.length > 0 && (
                    <button
                      type="button"
                      disabled={busy || (!manualEdited && selectedPatchIds.length === 0)}
                      onClick={handleApplyCurrent}
                      className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold disabled:opacity-50"
                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                      <span>Apply Selected to File</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {step === 'recursive_prompt' && (
            <div className="space-y-4">
              <div>
                <div className="font-semibold text-sm">
                  New Story Bible Name(s) Introduced by Approved Patches
                </div>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Approve any entity below to Quick-Add it and optionally run a follow-up ripple check (Hop {depth + 1}/{maxDepth}).
                </p>
              </div>
              {remainingDiscovered.length === 0 ? (
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  All discovered names have been handled.
                </div>
              ) : (
                <div className="space-y-2">
                  {remainingDiscovered.map((ent) => (
                    <div
                      key={ent.key}
                      className="rounded-xl border p-3 flex flex-wrap items-center justify-between gap-2"
                      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          {ent.kind === 'characters' ? (
                            <UserPlus className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                          ) : (
                            <MapPin className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
                          )}
                          <span className="font-semibold">{ent.name}</span>
                          <span className="text-[10px] opacity-70">({ent.kind})</span>
                        </div>
                        <div className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                          {ent.context}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDismissDiscovered(ent)}
                          className="px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                        >
                          Dismiss
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            const nextVisited = Array.from(new Set([...visitedKeys, ent.key]));
                            onQuickAddDiscovered(ent, depth + 1, nextVisited);
                          }}
                          className="px-2.5 py-1 rounded-md text-[11px] font-semibold"
                          style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                        >
                          Quick Add & Ripple
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="pt-2 border-t flex justify-end" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={() => setStep('summary')}
                  className="px-4 py-2 rounded-lg border font-medium hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  Finish
                </button>
              </div>
            </div>
          )}

          {step === 'summary' && (
            <div className="space-y-4 py-2">
              <div
                className="rounded-xl border p-4 space-y-2"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <CheckCircle2 className="w-4 h-4" style={{ color: 'var(--success)' }} />
                  <span>Ripple Review Complete</span>
                </div>
                <div className="space-y-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <div>
                    Updated files ({appliedFiles.length}):{' '}
                    {appliedFiles.length > 0 ? appliedFiles.map((f) => <code key={f} className="mr-1.5">{f}</code>) : 'None'}
                  </div>
                  <div>Skipped files: {skippedFiles.length}</div>
                  {rejectedTotal > 0 && <div>Rejected anchor hunks: {rejectedTotal}</div>}
                  {appliedFiles.length > 0 && (
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      Timestamped backups were saved in <code>.quillbot/backups/</code> and LanceDB RAG synced incrementally.
                    </div>
                  )}
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => onClose({ appliedFiles, skippedFiles })}
                  className="px-4 py-2 rounded-lg font-semibold"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
