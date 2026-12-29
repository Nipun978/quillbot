import { Fragment, useMemo, type ReactNode } from 'react';
import { isTagKnown, matchInlineTagsInLine } from '../editor/tagUtils';
import { useTagNavigation } from '../../contexts/TagNavigationContext';

function isSafeMarkdownHref(href?: string): boolean {
  if (!href) return false;
  const raw = href.trim();
  if (!raw) return false;
  if (raw.startsWith('#') || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
    return true;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  }
}

/**
 * Renders plain text containing inline @entity, @file/Heading#line, and #line tokens
 * as crisp clickable pill badges (with dashed amber warning styling for unresolved tags).
 */
export function renderTextWithTagPills(
  text: string,
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>,
  { interactive = true }: { interactive?: boolean } = {}
): ReactNode {
  if (!text) return text;
  const tags = matchInlineTagsInLine(text);
  if (tags.length === 0) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  tags.forEach((tag, idx) => {
    if (tag.start > cursor) {
      nodes.push(text.slice(cursor, tag.start));
    }
    const known = isTagKnown(tag, knownTagKeys);
    const modifier = !known
      ? ' cm-live-tag-pill--missing'
      : (tag.kind !== 'entity' ? ` cm-live-tag-pill--${tag.kind}` : '');
    const label = tag.kind === 'entity' ? `@${tag.displayLabel}` : tag.displayLabel;
    const title = known
      ? `Open ${tag.raw}`
      : `Unresolved tag (${tag.raw}) — not found in Story Bible`;

    if (interactive && onOpenTag) {
      nodes.push(
        <button
          key={`${tag.raw}-${tag.start}-${idx}`}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenTag(tag.raw);
          }}
          title={title}
          className={`cm-live-tag-pill${modifier}`}
        >
          {label}
        </button>
      );
    } else {
      nodes.push(
        <span
          key={`${tag.raw}-${tag.start}-${idx}`}
          title={title}
          className={`cm-live-tag-pill${modifier}`}
        >
          {label}
        </span>
      );
    }
    cursor = tag.end;
  });
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

export function decorateChildrenWithTagPills(
  children: ReactNode,
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>
): ReactNode {
  if (typeof children === 'string') {
    return renderTextWithTagPills(children, onOpenTag, knownTagKeys);
  }
  if (Array.isArray(children)) {
    return children.map((child, i) =>
      typeof child === 'string'
        ? <Fragment key={i}>{renderTextWithTagPills(child, onOpenTag, knownTagKeys)}</Fragment>
        : child
    );
  }
  return children;
}

export function buildTagMarkdownComponents(
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const safeLink = ({ href, children, ...rest }: any) => {
    if (!isSafeMarkdownHref(href)) {
      return <span>{children}</span>;
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
        {children}
      </a>
    );
  };
  if (!enabled) {
    return { a: safeLink };
  }
  const wrap = (Tag: 'p' | 'li' | 'td' | 'strong' | 'em' | 'h1' | 'h2' | 'h3' | 'h4' | 'blockquote') =>
    ({ children, ...rest }: any) => (
      <Tag {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</Tag>
    );
  return {
    a: safeLink,
    p: wrap('p'),
    li: wrap('li'),
    td: wrap('td'),
    strong: wrap('strong'),
    em: wrap('em'),
    h1: wrap('h1'),
    h2: wrap('h2'),
    h3: wrap('h3'),
    h4: wrap('h4'),
    blockquote: wrap('blockquote')
  };
}

/**
 * Convenience hook reading the global TagNavigationContext and returning
 * memoized ReactMarkdown `components` that render clickable @/# pills.
 */
export function useTagMarkdownComponents(currentFilePath?: string, enabled = true) {
  const { onOpenTag, knownTagKeys } = useTagNavigation();
  return useMemo(
    () =>
      buildTagMarkdownComponents(
        onOpenTag ? (rawTag: string) => onOpenTag(rawTag, currentFilePath) : undefined,
        knownTagKeys,
        { enabled }
      ),
    [onOpenTag, knownTagKeys, currentFilePath, enabled]
  );
}

/**
 * Lightweight inline renderer for non-markdown surfaces (graph node summaries,
 * memory cards, inspector descriptions).
 */
export function TagText({
  text,
  currentFilePath,
  interactive = true
}: {
  text: string;
  currentFilePath?: string;
  interactive?: boolean;
}) {
  const { onOpenTag, knownTagKeys } = useTagNavigation();
  return (
    <>
      {renderTextWithTagPills(
        text,
        onOpenTag ? (rawTag: string) => onOpenTag(rawTag, currentFilePath) : undefined,
        knownTagKeys,
        { interactive }
      )}
    </>
  );
}
