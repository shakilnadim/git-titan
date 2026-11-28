import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

const storageKey = 'git-titan.pane-sizes';
const listPanes = {
  staged: { label: 'Resize staged files', initial: 180 },
  unstaged: { label: 'Resize unstaged files', initial: 180 },
  stash: { label: 'Resize stashes', initial: 220 },
  branch: { label: 'Resize local branches', initial: 180 },
  remote: { label: 'Resize remote branches', initial: 180 },
  tag: { label: 'Resize tags', initial: 180 },
};
const listHeight = { min: 48, max: 800 };
const split = {
  references: { label: 'Resize References', min: 170, otherMin: 300, trailing: false, horizontal: false },
  'file-history': { label: 'Resize file history', min: 230, otherMin: 300, trailing: false, horizontal: false },
  details: { label: 'Resize details', min: 280, otherMin: 300, trailing: true, horizontal: false },
  commit: { label: 'Resize commit form', min: 140, otherMin: 96, trailing: true, horizontal: true },
  conflict: { label: 'Resize conflict comparison', min: 0.25, otherMin: 0.25, trailing: false, horizontal: false },
};
type ListPane = keyof typeof listPanes;
type Pane = keyof typeof split | ListPane;
type PaneSizes = Partial<Record<Pane, number>>;
const panes = [...Object.keys(split), ...Object.keys(listPanes)] as Pane[];
const PaneLayout = createContext({ sizes: {} as PaneSizes, save: (_pane: Pane, _size: number) => {} });

function isListPane(pane: Pane): pane is ListPane {
  return Object.hasOwn(listPanes, pane);
}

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
    '--file-history-width': sizes['file-history'] && `${sizes['file-history']}px`,
    '--details-width': sizes.details && `${sizes.details}px`,
    '--commit-height': sizes.commit && `${sizes.commit}px`,
    '--conflict-ratio': sizes.conflict,
  } as CSSProperties;

  return <PaneLayout.Provider value={{ sizes, save }}><main className="shell" style={style}>{children}</main></PaneLayout.Provider>;
}

export function ResizableList({ pane, children }: { pane: ListPane; children: ReactNode }) {
  const { sizes } = useContext(PaneLayout);
  const style = { '--list-height': `${sizes[pane] ?? listPanes[pane].initial}px` } as CSSProperties;
  return <div className="resizable-list" style={style}>
    <div className="resizable-list-content">{children}</div>
    <PaneDivider pane={pane} />
  </div>;
}

export function PaneDivider({ pane }: { pane: Pane }) {
  const { sizes, save } = useContext(PaneLayout);
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; position: number; size: number; total: number; next: number }>(null);
  const [percentage, setPercentage] = useState(50);
  const list = isListPane(pane);
  const { label, min, otherMin, trailing, horizontal } = list
    ? { label: listPanes[pane].label, min: listHeight.min, otherMin: 0, trailing: false, horizontal: true }
    : split[pane];
  const dimension = horizontal ? 'height' : 'width';
  const direction = trailing ? -1 : 1;
  const heightLimit = list ? sizes[pane] ?? listPanes[pane].initial : undefined;
  const dragProperty = list ? '--drag-list-height' : `--drag-${pane}`;

  useLayoutEffect(() => {
    if (list) return;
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
  }, [dimension, trailing, list]);

  function measure(handle: HTMLDivElement) {
    if (heightLimit !== undefined) return { size: heightLimit, total: listHeight.max };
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
    aria-label={label} aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={heightLimit ?? percentage}
    aria-valuemin={list ? min : undefined} aria-valuemax={list ? listHeight.max : undefined}
    aria-valuetext={list ? `${heightLimit} pixels maximum` : undefined}
    title={list ? `${label} (${heightLimit} px maximum)` : undefined}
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
      dragTarget(handle).style.setProperty(dragProperty, pane === 'conflict' ? String(active.next) : `${active.next}px`);
    }}
    onLostPointerCapture={(event) => {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      drag.current = null;
      const handle = event.currentTarget;
      if (handle.hasAttribute('data-dragging')) {
        delete handle.dataset.dragging;
        dragTarget(handle).style.removeProperty(dragProperty);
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
