import type { ChapterBeatSummary } from '../../types/ide';

interface BeatBarProps {
  filePath: string;
  fileKind: 'plan' | 'chapter';
  beats: ChapterBeatSummary[];
  activeBeat: number;
  onJumpToBeat: (beatNum: number) => void;
}

export function BeatBar({
  filePath,
  fileKind,
  beats,
  activeBeat,
  onJumpToBeat
}: BeatBarProps) {
  const chMatch = filePath.match(/chapter-(\d+)/i);
  const chapterNum = chMatch ? parseInt(chMatch[1], 10) : 1;

  return (
    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
      <span
        className="text-[10px] font-semibold uppercase tracking-wider shrink-0 mr-1"
        style={{ color: 'var(--text-muted)' }}
      >
        {fileKind === 'plan' ? `Ch ${chapterNum} Plan Beats:` : `Ch ${chapterNum} Prose Beats:`}
      </span>
      {beats.map((b) => {
        const isCurrent = b.num === activeBeat;
        return (
          <button
            key={b.num}
            type="button"
            onClick={() => onJumpToBeat(b.num)}
            title={b.title || `Jump to Beat ${b.num}`}
            className="px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap transition-colors border"
            style={{
              background: isCurrent ? 'var(--accent-soft)' : 'var(--bg-panel)',
              borderColor: isCurrent ? 'var(--accent)' : 'var(--border)',
              color: isCurrent ? 'var(--accent-hover)' : 'var(--text-secondary)'
            }}
          >
            Beat {b.num}
            {b.wordCount ? (
              <span className="ml-1 opacity-70">
                ({b.wordCount} {b.wordCount === 1 ? 'word' : 'words'})
              </span>
            ) : (
              ''
            )}
          </button>
        );
      })}
      {beats.length === 0 && (
        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          No beats detected yet
        </span>
      )}
    </div>
  );
}
