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
  beats,
  activeBeat,
  onJumpToBeat
}: BeatBarProps) {
  const chMatch = filePath.match(/chapter-(\d+)/i);
  const chapterNum = chMatch ? parseInt(chMatch[1], 10) : 1;

  return (
    <div className="flex items-center gap-1 min-w-0 flex-nowrap overflow-x-auto no-scrollbar">
      {beats.map((b) => {
        const isCurrent = b.num === activeBeat;
        return (
          <button
            key={b.num}
            type="button"
            onClick={() => onJumpToBeat(b.num)}
            title={b.title ? `Beat ${b.num}: ${b.title}` : `Jump to Beat ${b.num}`}
            className="px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors border"
            style={{
              background: isCurrent ? 'var(--accent-soft)' : 'var(--bg-panel)',
              borderColor: isCurrent ? 'var(--accent)' : 'var(--border)',
              color: isCurrent ? 'var(--accent-hover)' : 'var(--text-secondary)'
            }}
          >
            Beat {b.num}
          </button>
        );
      })}
      {beats.length === 0 && (
        <span className="text-[11px] whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>
          Ch {chapterNum} · No beats yet
        </span>
      )}
    </div>
  );
}
