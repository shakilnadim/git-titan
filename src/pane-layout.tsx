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
  'command-history': { label: 'Resize command history', min: 120, otherMin: 0, trailing: true, horizontal: true },
  conflict: { label: 'Resize conflict comparison', min: 0.25, otherMin: 0.25, trailing: false, horizontal: false },
};
type ListPane = keyof typeof listPanes;
type Pane = keyof typeof split | ListPane;
const historyColumns = {
  'history-graph': { label: 'Graph', min: 36 },
  'history-commit': { label: 'Commit', min: 44 },
  'history-author': { label: 'Author', min: 42 },
  'history-date': { label: 'Date', min: 32 },
  'history-sha': { label: 'SHA', min: 30 },
};
type HistoryColumn = keyof typeof historyColumns;
const defaultGraphShare = 0.3;
type LayoutItem = Pane | HistoryColumn;
type PaneSizes = Partial<Record<LayoutItem, number>>;
const columnKeys = Object.keys(historyColumns) as HistoryColumn[];
const columnMinimums = columnKeys.map(column => historyColumns[column].min);
const panes = [...Object.keys(split), ...Object.keys(listPanes), ...columnKeys] as LayoutItem[];
const PaneLayout = createContext({ sizes: {} as PaneSizes, save: (_pane: LayoutItem, _size: number) => {} });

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

  function save(pane: LayoutItem, size: number) {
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
    '--command-history-height': sizes['command-history'] && `${sizes['command-history']}px`,
    '--conflict-ratio': sizes.conflict,
  } as CSSProperties;

  return <PaneLayout.Provider value={{ sizes, save }}><main className="shell" style={style}>{children}</main></PaneLayout.Provider>;
}

export function HistoryColumns({ repository, graphWidth, children }: {
  repository: string;
  graphWidth: number;
  children: ReactNode;
}) {
  const { sizes } = useContext(PaneLayout);
  const key = `git-titan.history-columns:${repository}`;
  const [savedWidths, setSavedWidths] = useState<PaneSizes>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
      return saved ?? sizes;
    } catch {
      return sizes;
    }
  });
  const container = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const scrollbars = useRef<HTMLDivElement>(null);
  function availableWidth() {
    const style = getComputedStyle(header.current!);
    return Math.max(0, Math.floor(header.current!.getBoundingClientRect().width - parseFloat(style.paddingRight) -
      parseFloat(style.columnGap) * (columnKeys.length - 1)));
  }

  function displayWidths(widths: number[]) {
    container.current!.style.setProperty('--history-tracks', widths.map(width => `${width}px`).join(' '));
  }

  function currentWidths() {
    return Array.from(header.current!.children, cell => cell.getBoundingClientRect().width);
  }

  function resizeColumn(index: number, width: number, baseline: number[], persist = false) {
    const available = availableWidth();
    const requested = [...baseline];
    const reserved = baseline.reduce((sum, size, i) =>
      sum + (i < index ? size : i > index ? columnMinimums[i] : 0), 0);
    requested[index] = Math.max(columnMinimums[index], Math.min(available - reserved, Math.round(width)));
    const rightColumns = columnKeys.map((_, i) => i).slice(index + 1);
    const widths = fitHistoryWidths(requested, available, rightColumns);
    displayWidths(widths);
    if (persist) {
      const next = Object.fromEntries(columnKeys.map((column, i) => [column, widths[i]]));
      setSavedWidths(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Keep the repository sizing for the current session.
      }
    }
  }

  useLayoutEffect(() => {
    function fit() {
      const available = availableWidth();
      // A wide graph scrolls inside its column, so by default it gets at most a share of the space.
      const graphDefault = Math.max(columnMinimums[0], Math.min(graphWidth, Math.round(available * defaultGraphShare)));
      const defaults = [graphDefault, columnMinimums[1], Math.min(100, Math.max(54, window.innerWidth * 0.07)), 47, 54];
      const widths = columnKeys.map((column, index) => {
        const width = savedWidths[column];
        return typeof width === 'number' && Number.isFinite(width) ? Math.max(columnMinimums[index], width) : defaults[index];
      });
      if (!Number.isFinite(savedWidths['history-commit'])) {
        widths[1] = Math.max(columnMinimums[1], available - widths.reduce((sum, width, index) => index === 1 ? sum : sum + width, 0));
      }
      displayWidths(fitHistoryWidths(widths, available, [1, 0, 2, 3, 4]));
    }

    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, [graphWidth, savedWidths]);

  useLayoutEffect(() => {
    const history = container.current!;
    const bars = Array.from(scrollbars.current!.children) as HTMLElement[];
    const rows = history.querySelectorAll('.commit-row, .graph-work-row');
    const contentWidths = bars.map(() => 0);
    for (const row of rows) {
      for (const [index, cell] of Array.from(row.children).entries()) {
        const content = cell.firstElementChild;
        if (content) contentWidths[index] = Math.max(contentWidths[index], Math.ceil(content.getBoundingClientRect().width));
      }
    }
    for (const [index, bar] of bars.entries()) {
      (bar.firstElementChild as HTMLElement).style.width = `${contentWidths[index]}px`;
      history.style.setProperty(`--column-scroll-${index + 1}`, `${-bar.scrollLeft}px`);
    }
  }, [children]);

  return <div className="history-columns" ref={container}
    onWheel={(event) => {
      // Rows clip their cells, so horizontal wheel and trackpad gestures go to the column's own scrollbar.
      const deltaX = event.deltaX || (event.shiftKey ? event.deltaY : 0);
      if (!deltaX || Math.abs(deltaX) < Math.abs(event.deltaY) && !event.shiftKey) return;
      if (event.target instanceof Node && scrollbars.current!.contains(event.target)) return;
      const index = Array.from(header.current!.children).findIndex((heading) => {
        const { left, right } = heading.getBoundingClientRect();
        return event.clientX >= left && event.clientX < right;
      });
      const bar = scrollbars.current!.children[index];
      if (bar) bar.scrollLeft += event.deltaMode === WheelEvent.DOM_DELTA_LINE ? deltaX * 16 : deltaX;
    }}
    onPointerOver={(event) => {
      if (event.target instanceof Element) updateHistoryTooltip(event.target.closest('[data-history-value]'));
    }}
    onPointerOut={(event) => {
      if (!(event.target instanceof Element)) return;
      const value = event.target.closest('[data-history-value]');
      if (value && !(event.relatedTarget instanceof Node && value.contains(event.relatedTarget))) value.removeAttribute('title');
    }}>
    <div className="columns history-header" ref={header}>
      {columnKeys.map((column, index) => <HistoryColumnHeader key={column} column={column}
        currentWidths={currentWidths} resize={(width, baseline, persist) => resizeColumn(index, width, baseline, persist)} />)}
    </div>
    {children}
    <div className="columns history-scrollbars" ref={scrollbars}>
      {columnKeys.map((column, index) => <div key={column} className="history-column-scrollbar"
        aria-label={`Scroll ${historyColumns[column].label} column horizontally`}
        onScroll={(event) => {
          container.current!.style.setProperty(`--column-scroll-${index + 1}`, `${-event.currentTarget.scrollLeft}px`);
        }}><span /></div>)}
    </div>
  </div>;
}

function fitHistoryWidths(widths: number[], available: number, order: number[]) {
  let excess = widths.reduce((sum, width) => sum + width, 0) - available;
  for (const index of order) {
    if (excess <= 0) break;
    const reduction = Math.min(excess, widths[index] - columnMinimums[index]);
    widths[index] -= reduction;
    excess -= reduction;
  }
  if (excess > 0) {
    const scale = available / (available + excess);
    return widths.map(width => width * scale);
  }
  return widths;
}

function updateHistoryTooltip(value: Element | null) {
  if (!(value instanceof HTMLElement)) return;
  const cell = value.closest('.history-cell');
  if (!(cell instanceof HTMLElement)) return;
  const valueBounds = value.getBoundingClientRect();
  const cellLeft = cell.getBoundingClientRect().left;
  const clipped = value.scrollWidth > value.clientWidth || valueBounds.left < cellLeft - 0.5 ||
    valueBounds.right > cellLeft + cell.clientWidth + 0.5;
  if (clipped) value.title = value.dataset.historyValue || value.textContent || '';
  else value.removeAttribute('title');
}

function HistoryColumnHeader({ column, currentWidths, resize }: {
  column: HistoryColumn;
  currentWidths: () => number[];
  resize: (width: number, baseline: number[], persist?: boolean) => void;
}) {
  const cell = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ pointer: number; x: number; width: number; baseline: number[]; next?: number }>(null);
  const { label, min } = historyColumns[column];
  const [width, setWidth] = useState(min);

  useLayoutEffect(() => {
    const header = cell.current!;
    const observer = new ResizeObserver(() => setWidth(Math.round(header.getBoundingClientRect().width)));
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  return <span ref={cell} className="history-column-heading">
    {label}
    <span className="pane-divider history-column-divider" role="separator" tabIndex={0}
      aria-label={`Resize ${label} column`} aria-orientation="vertical" aria-valuemin={min}
      aria-valuenow={width} aria-valuetext={`${width} pixels`}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        drag.current = { pointer: event.pointerId, x: event.clientX, width: cell.current!.getBoundingClientRect().width, baseline: currentWidths() };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        active.next = Math.max(min, Math.round(active.width + event.clientX - active.x));
        event.currentTarget.dataset.dragging = '';
        resize(active.next, active.baseline);
      }}
      onLostPointerCapture={(event) => {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        drag.current = null;
        delete event.currentTarget.dataset.dragging;
        if (active.next !== undefined) resize(active.next, active.baseline, true);
      }}
      onKeyDown={(event) => {
        const { key } = event;
        if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home') return;
        event.preventDefault();
        const current = cell.current!.getBoundingClientRect().width;
        resize(key === 'Home' ? min : current + (key === 'ArrowLeft' ? -10 : 10), currentWidths(), true);
      }} />
  </span>;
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
  const commandHistory = pane === 'command-history';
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
    const after = commandHistory ? before : handle.nextElementSibling!;
    const observer = new ResizeObserver(() => {
      if (commandHistory) {
        const { size, total } = measureCommandHistory(handle);
        setPercentage(Math.round(100 * size / total));
        return;
      }
      const first = before.getBoundingClientRect()[dimension];
      const second = after.getBoundingClientRect()[dimension];
      if (first + second > 0) setPercentage(Math.round(100 * (trailing ? second : first) / (first + second)));
    });
    observer.observe(before);
    if (after !== before) observer.observe(after);
    return () => observer.disconnect();
  }, [dimension, trailing, list, commandHistory]);

  function measure(handle: HTMLDivElement) {
    if (heightLimit !== undefined) return { size: heightLimit, total: listHeight.max };
    if (commandHistory) return measureCommandHistory(handle);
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
    aria-controls={commandHistory ? 'command-history' : undefined}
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

function measureCommandHistory(handle: HTMLDivElement) {
  // The footer renders its children in reverse order, placing the handle above the panel.
  const panel = handle.previousElementSibling!;
  return { size: panel.getBoundingClientRect().height, total: parseFloat(getComputedStyle(panel).maxHeight) };
}
