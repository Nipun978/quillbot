interface DiffLinePreviewProps {
  before: string;
  after: string;
  operation?: string;
}

function splitLines(text = ''): string[] {
  const clean = String(text || '').replace(/\r\n/g, '\n');
  if (!clean) return [];
  return clean.split('\n');
}

function highlightInlineDiff(beforeLine: string, afterLine: string) {
  let prefix = 0;
  const maxPrefix = Math.min(beforeLine.length, afterLine.length);
  while (prefix < maxPrefix && beforeLine[prefix] === afterLine[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(beforeLine.length - prefix, afterLine.length - prefix);
  while (
    suffix < maxSuffix &&
    beforeLine[beforeLine.length - 1 - suffix] === afterLine[afterLine.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    bStart: beforeLine.slice(0, prefix),
    bMid: beforeLine.slice(prefix, beforeLine.length - suffix),
    bEnd: suffix > 0 ? beforeLine.slice(beforeLine.length - suffix) : '',
    aStart: afterLine.slice(0, prefix),
    aMid: afterLine.slice(prefix, afterLine.length - suffix),
    aEnd: suffix > 0 ? afterLine.slice(afterLine.length - suffix) : ''
  };
}

export function DiffLinePreview({ before, after, operation = '' }: DiffLinePreviewProps) {
  const isRemovalOnly = operation === 'remove_line' || !String(after || '').trim();
  const isAppendOnly =
    operation === 'append_section' ||
    (operation === 'append_bullet' && String(before || '').startsWith('(End of'));

  const beforeLines = isAppendOnly ? [] : splitLines(before);
  const afterLines = isRemovalOnly ? [] : splitLines(after);

  if (operation === 'replace_line' && beforeLines.length === 1 && afterLines.length === 1) {
    const parts = highlightInlineDiff(beforeLines[0], afterLines[0]);
    return (
      <div className="rounded border overflow-hidden font-mono text-[11px]" style={{ borderColor: 'var(--border)' }}>
        <div className="qb-diff-remove">
          <span className="select-none opacity-75 mr-1.5">-</span>
          {parts.bStart}
          {parts.bMid ? <span className="qb-diff-word-remove">{parts.bMid}</span> : null}
          {parts.bEnd}
        </div>
        <div className="qb-diff-add">
          <span className="select-none opacity-75 mr-1.5">+</span>
          {parts.aStart}
          {parts.aMid ? <span className="qb-diff-word-add">{parts.aMid}</span> : null}
          {parts.aEnd}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded border overflow-hidden font-mono text-[11px]" style={{ borderColor: 'var(--border)' }}>
      {beforeLines.map((line, i) => (
        <div key={`b-${i}`} className="qb-diff-remove">
          <span className="select-none opacity-75 mr-1.5">-</span>
          {line || ' '}
        </div>
      ))}
      {afterLines.map((line, i) => (
        <div key={`a-${i}`} className="qb-diff-add">
          <span className="select-none opacity-75 mr-1.5">+</span>
          {line || ' '}
        </div>
      ))}
    </div>
  );
}
