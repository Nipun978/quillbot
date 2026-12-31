import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface ThemeSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface ThemeSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: ThemeSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  ariaLabel?: string;
}

export function ThemeSelect({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  disabled = false,
  className = '',
  buttonClassName = '',
  ariaLabel
}: ThemeSelectProps) {
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value) || null;

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const toggleOpen = () => {
    if (disabled) return;
    if (!open && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      setOpenUp(spaceBelow < 220 && rect.top > 220);
      const currIdx = options.findIndex((o) => o.value === value);
      setHighlightedIdx(currIdx >= 0 ? currIdx : 0);
    }
    setOpen((v) => !v);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleOpen();
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      let next = highlightedIdx;
      for (let i = 0; i < options.length; i++) {
        next = (next + 1) % options.length;
        if (!options[next].disabled) break;
      }
      setHighlightedIdx(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      let next = highlightedIdx;
      for (let i = 0; i < options.length; i++) {
        next = (next - 1 + options.length) % options.length;
        if (!options[next].disabled) break;
      }
      setHighlightedIdx(next);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = options[highlightedIdx];
      if (opt && !opt.disabled) {
        onChange(opt.value);
        setOpen(false);
      }
    }
  };

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={toggleOpen}
        onKeyDown={handleKeyDown}
        className={`w-full flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs outline-none transition-colors disabled:opacity-50 ${buttonClassName}`}
        style={{
          background: 'var(--bg-input)',
          borderColor: open ? 'var(--accent)' : 'var(--border)',
          color: selected ? 'var(--text-primary)' : 'var(--text-muted)',
          fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, sans-serif'
        }}
      >
        <span className="truncate">{selected ? selected.label : placeholder}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          style={{ color: 'var(--text-muted)' }}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute left-0 right-0 z-[70] max-h-60 overflow-y-auto rounded-lg border shadow-xl p-1 ${openUp ? 'bottom-full mb-1' : 'top-full mt-1'}`}
          style={{
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border-strong)',
            fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, sans-serif'
          }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightedIdx;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={opt.disabled}
                onMouseEnter={() => setHighlightedIdx(idx)}
                onClick={() => {
                  if (opt.disabled) return;
                  onChange(opt.value);
                  setOpen(false);
                }}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-left text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                style={{
                  background: isSelected
                    ? 'var(--accent-soft)'
                    : isHighlighted
                      ? 'var(--bg-hover)'
                      : 'transparent',
                  color: isSelected ? 'var(--text-primary)' : 'var(--text-secondary)'
                }}
              >
                <div className="min-w-0">
                  <div className={`truncate ${isSelected ? 'font-medium' : ''}`}>{opt.label}</div>
                  {opt.description && (
                    <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
                      {opt.description}
                    </div>
                  )}
                </div>
                {isSelected && <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
