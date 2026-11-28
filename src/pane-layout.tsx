import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

const storageKey = 'git-titan.pane-sizes';
type Pane = 'references' | 'details' | 'commit' | 'conflict';
type PaneSizes = Partial<Record<Pane, number>>;
const panes: Pane[] = ['references', 'details', 'commit', 'conflict'];
const PaneLayout = createContext<(pane: Pane, size: number) => void>(() => {});

function readSizes(): PaneSizes {
  const sizes: PaneSizes = {};
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    for (const pane of panes) {
      const value = saved?.[pane];
      if (Number.isFinite(value) && value > 0) {
        sizes[pane] = pane === 'conflict' ? Math.min(0.75, Math.max(0.25, value)) : value;
      }
    }
  } catch {
    // Start with the default layout if storage is unavailable.
  }
  return sizes;
}

export function PaneLayoutProvider({ children }: { children: ReactNode }) {
  const [sizes, setSizes] = useState(readSizes);
  const current = useRef(sizes);

  function save(pane: Pane, size: number) {
    const next = { ...current.current, [pane]: size };
    current.current = next;
    setSizes(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Keep the resized layout for the current session.
    }
  }

  const style = {
    '--references-width': sizes.references && `${sizes.references}px`,
    '--details-width': sizes.details && `${sizes.details}px`,
    '--commit-height': sizes.commit && `${sizes.commit}px`,
    '--conflict-ratio': sizes.conflict,
  } as CSSProperties;

  return <PaneLayout.Provider value={save}><main className="shell" style={style}>{children}</main></PaneLayout.Provider>;
}

const split = {
  references: { label: 'Resize References', min: 170, otherMin: 300, trailing: false, horizontal: false },
  details: { label: 'Resize details', min: 280, otherMin: 300, trailing: true, horizontal: false },
  commit: { label: 'Resize commit form', min: 140, otherMin: 96, trailing: true, horizontal: true },
  conflict: { label: 'Resize conflict comparison', min: 0.25, otherMin: 0.25, trailing: false, horizontal: false },
};

export function PaneDivider({ pane }: { pane: Pane }) {
  const save = useContext(PaneLayout);
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; position: number; size: number; total: number; next: number }>(null);
  const [percentage, setPercentage] = useState(50);
  const { label, min, otherMin, trailing, horizontal } = split[pane];
  const dimension = horizontal ? 'height' : 'width';
  const direction = trailing ? -1 : 1;

  useLayoutEffect(() => {
    const handle = divider.current!;
    const before = handle.previousElementSibling!;
    const after = handle.nextElementSibling!;
    const observer = new ResizeObserver(() => {
      const first = before.getBoundingClientRect()[dimension];
      const second = after.getBoundingClientRect()[dimension];
      if (first + second > 0) setPercentage(Math.round(100 * (trailing ? second : first) / (first + second)));
    });
    observer.observe(before);
    observer.observe(after);
    return () => observer.disconnect();
  }, [dimension, trailing]);

  function measure(handle: HTMLDivElement) {
    const before = handle.previousElementSibling!.getBoundingClientRect()[dimension];
    const after = handle.nextElementSibling!.getBoundingClientRect()[dimension];
    return { size: trailing ? after : before, total: before + after };
  }

  function constrain(size: number, total: number) {
    if (pane === 'conflict') return Math.min(1 - otherMin, Math.max(min, size / total));
    return Math.round(Math.max(min, Math.min(total - otherMin, size)));
  }

  function dragTarget(handle: HTMLDivElement) {
    return pane === 'conflict' ? handle.closest<HTMLElement>('.conflict-resolver')! : handle.parentElement!;
  }

  return <div ref={divider} className={`pane-divider divider-${pane}`} role="separator" tabIndex={0}
    aria-label={label} aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={percentage}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current) return;
      const handle = event.currentTarget;
      const { size, total } = measure(handle);
      drag.current = { pointer: event.pointerId, position: horizontal ? event.clientY : event.clientX,
        size, total, next: constrain(size, total) };
      handle.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      const position = horizontal ? event.clientY : event.clientX;
      active.next = constrain(active.size + direction * (position - active.position), active.total);
      const handle = event.currentTarget;
      handle.dataset.dragging = '';
      dragTarget(handle).style.setProperty(`--drag-${pane}`, pane === 'conflict' ? String(active.next) : `${active.next}px`);
    }}
    onLostPointerCapture={(event) => {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      drag.current = null;
      const handle = event.currentTarget;
      if (handle.hasAttribute('data-dragging')) {
        delete handle.dataset.dragging;
        dragTarget(handle).style.removeProperty(`--drag-${pane}`);
        save(pane, active.next);
      }
    }}
    onKeyDown={(event) => {
      const { key } = event;
      const increase = horizontal ? 'ArrowDown' : 'ArrowRight';
      const decrease = horizontal ? 'ArrowUp' : 'ArrowLeft';
      if (key !== increase && key !== decrease && key !== 'Home' && key !== 'End') return;
      event.preventDefault();
      const { size, total } = measure(event.currentTarget);
      const next = key === 'Home' ? 0 : key === 'End' ? total : size + (key === increase ? 10 : -10) * direction;
      save(pane, constrain(next, total));
    }} />;
}
