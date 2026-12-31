import { Activity, Fragment, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type DragEvent as ReactDragEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import { Avatar } from './avatar';
import { CommandHistory } from './command-history';
import { scanConflictBlocks, type ConflictBlock } from './conflicts';
import { ErrorMessage } from './error-message';
import { hunkHeader, parseTextHunks } from './diff-hunks';
import { laneWidth, layoutGraph, rowHeight, type EdgePath, type GraphRow } from './graph';
import { HistoryColumns, PaneDivider, PaneLayoutProvider, ResizableList } from './pane-layout';
import { RepositorySearch, searchModeFromShortcut, type SearchMode } from './repository-search';
import type { BranchDeletion, BranchStart, BulkBranchMenuTarget, ChangedFile, ChangeGroup, Commit, CommitAgent, CommitDetails, CommitOperation, CommitOperationAction, ConflictDetails, ConflictResolution, DiscardAllTarget, DiscardFileTarget, DiscardHunkTarget, FileDiff, FileHistoryEntry, LocalChanges, LocalLineStats, PendingCommitOperation, PullRequestSource, Ref, RemoteAction, Repository, RepositoryUpdate, ResetMode, SoloHistory, SoloTarget, StashAction, StashDetails, StashEntry, StashGroup, TabSession, TextDiffHunk } from './shared';
import './style.css';

const colors = ['#96d8a2', '#87b8f5', '#d4a4fa', '#efb479', '#70cecb', '#ec91a8'];
const repositoryRefreshInterval = 3_000;
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', '?': 'Untracked', U: 'Unmerged' };
const commitOperationLabels: Record<CommitOperation, string> = { revert: 'Revert', 'cherry-pick': 'Cherry-pick' };

type StashFileSelection = { path: string; stashId: string; stashGroup: StashGroup; index: number };
type FileSelection = ({ path: string } & ({ commitId: string; index: number } | { group: ChangeGroup })) | StashFileSelection;
type HistorySelection = string | null | StashEntry;
type SelectFile = (file: FileSelection) => void;
type SelectHunk = (hunk: string, lineOffsets?: number[]) => void;
// file is the path to follow in file history; current, when different, is the path the file has now.
type OpenFileMenu = (event: MouseEvent, file: string, start?: string, local?: { group: ChangeGroup; path: string }, current?: string) => void;
type SuccessNotice = { id: number; path: string; text: string };
type StashControls = {
  busy: boolean;
  run: (action: StashAction) => Promise<boolean>;
  remove: (entry: StashEntry) => void;
  menu: (event: MouseEvent, entry: StashEntry) => void;
};
type SyncStatus = { branch: string; running?: RemoteAction; error?: string; forcePushLease?: string };
type RepositoryForm = { mode: 'create'; name: string; start?: BranchStart } | { mode: 'rename'; oldName: string; name: string };
type BranchMerge = { source: string; destination: string; currentBranch: string };
type HistoryBadge = { kind: 'tag'; name: string } | { kind: 'branch'; name: string; local: boolean; remotes: string[] };
type PendingAbort = { expected: string; squash: boolean };
const branchDragType = 'application/x-git-titan-branch';
const stashGroups = [{ group: 'staged', label: 'Staged' }, { group: 'unstaged', label: 'Unstaged' }, { group: 'untracked', label: 'Untracked' }] as const;

function sameStash(left: StashEntry | undefined, right: StashEntry) {
  return left?.id === right.id && left.selector === right.selector;
}

function SuccessToast({ notice, hidden, onDismiss }: { notice: SuccessNotice; hidden: boolean; onDismiss: (id: number) => void }) {
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setClosing(true), 5_000);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => onDismiss(notice.id), 160);
    return () => window.clearTimeout(timer);
  }, [closing, notice.id, onDismiss]);

  return <div className="success-toast" hidden={hidden} data-closing={closing}>
    <span className="toast-check" aria-hidden="true">✓</span>
    <span role="status">{notice.text}</span>
    <button type="button" className="close-icon success-close" aria-label="Dismiss success message"
      title="Dismiss success message" disabled={closing} onClick={() => setClosing(true)} />
  </div>;
}

function Popup({ heading, children, actions, onDismiss, alert = false }: {
  heading: string; children: ReactNode; actions: ReactNode; onDismiss: () => void; alert?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();

  useEffect(() => {
    const popup = dialog.current!;
    popup.showModal();
    return () => popup.close();
  }, []);

  return <dialog ref={dialog} className="error-popup" role={alert ? 'alertdialog' : undefined} aria-labelledby={title} aria-describedby={description}
    onCancel={(event) => { event.preventDefault(); onDismiss(); }}>
    <h2 id={title}>{heading}</h2>
    <div id={description} className="popup-body">{children}</div>
    <footer>{actions}</footer>
  </dialog>;
}

function ErrorPopup({ error, onDismiss }: { error: string; onDismiss: () => void }) {
  return <Popup heading="Git error" alert onDismiss={onDismiss}
    actions={<button className="open-button" type="button" onClick={onDismiss}>Close</button>}>{error}</Popup>;
}

function upstreamName(repo: Repository) {
  return repo.upstream && `${repo.upstream.remote}/${repo.upstream.ref.slice('refs/heads/'.length)}`;
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function BrandMark() {
  return <img className="brand-mark" src="/assets/git-titan.png" alt="" />;
}

function ActionIcon({ name }: { name: 'pull' | 'push' | 'stash' | 'branch' }) {
  return <span className={`action-icon icon-${name}`} aria-hidden="true">{name === 'branch' && <i />}</span>;
}

type HistoryEntry = { kind: 'commit'; commit: Commit } | { kind: 'stash'; stash: StashEntry };

// Place each stash directly above the commit it was created on. When that commit is outside
// the loaded history, fall back to the stash's creation time.
function historyEntries(commits: Commit[], stashes: StashEntry[]): HistoryEntry[] {
  const indices = new Map(commits.map(({ id }, index) => [id, index]));
  const placed = new Map<number, StashEntry[]>();
  for (const stash of stashes) {
    let index = indices.get(stash.base);
    if (index === undefined) {
      const created = Date.parse(stash.date);
      index = commits.findIndex((commit) => Date.parse(commit.date) <= created);
      if (index === -1) index = commits.length;
    }
    placed.set(index, [...placed.get(index) ?? [], stash]);
  }
  const entries: HistoryEntry[] = [];
  for (let index = 0; index <= commits.length; index++) {
    for (const stash of placed.get(index) ?? []) entries.push({ kind: 'stash', stash });
    if (index < commits.length) entries.push({ kind: 'commit', commit: commits[index] });
  }
  return entries;
}

// color is the hovered line's lane color, so every row can highlight the same line; source links have none.
type GraphHover = { text: string; x: number; y: number; color?: number } | null;

function GraphCell({ row, width, stash = false, highlight, describe, onHover }: {
  row: GraphRow;
  highlight?: number;
  width: number;
  stash?: boolean;
  describe: (chains: number[]) => string;
  onHover: (hover: GraphHover) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const shapes = useRef<{ path: Path2D; label: string; color?: number; node?: boolean }[]>([]);
  useEffect(() => {
    const surface = canvas.current!;
    const scale = window.devicePixelRatio || 1;
    surface.width = Math.round(width * scale);
    surface.height = Math.round(rowHeight * scale);
    const ctx = surface.getContext('2d')!;
    ctx.scale(scale, scale);
    ctx.lineWidth = 1.6;
    const x = (lane: number) => 15 + lane * laneWidth;
    const middle = rowHeight / 2;
    const drawn: typeof shapes.current = [];

    function edgePath({ from, to, startsAtCommit, endsAtCommit }: EdgePath) {
      const path = new Path2D();
      path.moveTo(x(from), startsAtCommit ? middle : 0);
      if (from === to) path.lineTo(x(to), endsAtCommit ? middle : rowHeight);
      else path.bezierCurveTo(x(from), middle + 13, x(to), middle + 4, x(to), rowHeight);
      return path;
    }

    // The hovered line is drawn a touch heavier with a faint glow in its own color.
    function strokeLine(path: Path2D, color: number) {
      const hex = colors[color % colors.length];
      ctx.save();
      ctx.strokeStyle = hex;
      if (color === highlight) {
        ctx.lineWidth = 2.2;
        ctx.shadowColor = `${hex}80`;
        ctx.shadowBlur = 4;
      }
      ctx.stroke(path);
      ctx.restore();
    }

    for (const edge of row.edges) {
      const path = edgePath(edge);
      strokeLine(path, edge.color);
      drawn.push({ path, label: describe(edge.chains), color: edge.color });
    }

    ctx.strokeStyle = colors[row.color % colors.length];
    if (row.incoming) {
      const path = edgePath({ from: row.lane, to: row.lane, endsAtCommit: true });
      strokeLine(path, row.color);
      drawn.push({ path, label: describe(row.chains), color: row.color });
    }

    ctx.save();
    ctx.strokeStyle = '#78828c';
    ctx.lineWidth = 2;
    ctx.setLineDash([3, 4]);
    for (const link of row.sourceLinks) {
      const path = edgePath(link);
      ctx.stroke(path);
      drawn.push({ path, label: 'Pull request source link' });
    }
    ctx.restore();
    const node = new Path2D();
    if (stash) {
      ctx.setLineDash([2, 2]);
      node.rect(x(row.lane) - 4.5, middle - 4.5, 9, 9);
    } else {
      node.arc(x(row.lane), middle, 4, 0, Math.PI * 2);
    }
    ctx.fillStyle = '#14191e';
    ctx.fill(node);
    if (row.color === highlight) ctx.lineWidth = 2.2;
    ctx.stroke(node);
    const nodeTarget = new Path2D();
    nodeTarget.arc(x(row.lane), middle, 7, 0, Math.PI * 2);
    drawn.push({ path: nodeTarget, label: describe(row.chains), color: row.color, node: true });
    shapes.current = drawn;
  }, [row, width, stash, highlight, describe]);

  function hover(event: ReactPointerEvent<HTMLCanvasElement>) {
    const ctx = canvas.current!.getContext('2d')!;
    const { left, top } = canvas.current!.getBoundingClientRect();
    const px = event.clientX - left;
    const py = event.clientY - top;
    ctx.save();
    // Hit-test in CSS pixels with a forgiving stroke width.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.lineWidth = 7;
    const hit = [...shapes.current].reverse().find(({ path, node }) => node ? ctx.isPointInPath(path, px, py) : ctx.isPointInStroke(path, px, py));
    ctx.restore();
    onHover(hit ? { text: hit.label, x: event.clientX, y: event.clientY, color: hit.color } : null);
  }

  return <canvas aria-hidden="true" ref={canvas} style={{ width, height: rowHeight }}
    onPointerMove={hover} onPointerLeave={() => onHover(null)} />;
}

// Only rows that draw the hovered line get its color, so the rest skip redrawing.
function graphHighlight(row: GraphRow, hover: GraphHover) {
  const color = hover?.color;
  if (color === undefined) return undefined;
  return row.color === color || row.edges.some((edge) => edge.color === color) ? color : undefined;
}

function mergedBranchName(subject: string) {
  return /^Merge (?:branch|remote-tracking branch) '([^']+)'/.exec(subject)?.[1]
    ?? /^Merge pull request #\d+ from (\S+)/.exec(subject)?.[1];
}

type ReferenceSection = 'stash' | 'branch' | 'remote' | 'tag';
type RepositorySection = ReferenceSection | 'commands';

const commitAgentKey = 'git-titan.commit-agent';
const commitAgents: readonly CommitAgent[] = ['codex', 'claude', 'copilot'];

function readCommitAgent(): CommitAgent {
  try {
    const saved = localStorage.getItem(commitAgentKey);
    if (commitAgents.includes(saved as CommitAgent)) return saved as CommitAgent;
  } catch {
    // Use the default when storage is unavailable.
  }
  return 'codex';
}

function saveCommitAgent(agent: CommitAgent) {
  try {
    localStorage.setItem(commitAgentKey, agent);
  } catch {
    // Keep the choice for the current session.
  }
}

function readSectionOpen(path: string, section: RepositorySection) {
  try {
    const saved = localStorage.getItem(`git-titan.sections.${section}.${path}`);
    if (saved === 'open' || saved === 'closed') return saved === 'open';
  } catch {
    // Use the default when storage is unavailable.
  }
  return section !== 'commands';
}

function saveSectionOpen(path: string, section: RepositorySection, open: boolean) {
  try {
    localStorage.setItem(`git-titan.sections.${section}.${path}`, open ? 'open' : 'closed');
  } catch {
    // Keep the setting in memory for the current session.
  }
}

type RefFolder = { name: string; path: string; folders: RefFolder[]; refs: Ref[] };

function buildRefTree(refs: readonly Ref[]): RefFolder {
  const root: RefFolder = { name: '', path: '', folders: [], refs: [] };
  for (const ref of refs) {
    const parts = ref.name.split('/');
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      const path = folder.path ? `${folder.path}/${part}` : part;
      let child = folder.folders.find((entry) => entry.name === part);
      if (!child) {
        child = { name: part, path, folders: [], refs: [] };
        folder.folders.push(child);
      }
      folder = child;
    }
    folder.refs.push(ref);
  }
  return root;
}

function FolderIcon({ open }: { open: boolean }) {
  return <svg className="folder-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    {open ? <path d="M1.5 3.5h4l1.5 1.5h6.5v1.5H4.2L2 12.5h-.5zM4.2 6.5h11l-2.2 6H2z" fill="currentColor" />
      : <path d="M1.5 3h4.2l1.5 1.5h7.3v8.5H1.5z" fill="currentColor" />}
  </svg>;
}

function RefIcon({ kind }: { kind: Ref['kind'] }) {
  if (kind === 'tag') return <svg className="ref-icon tag" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M2 2.75v4.1c0 .4.16.78.44 1.06l5.65 5.65a1.5 1.5 0 0 0 2.12 0l3.33-3.33a1.5 1.5 0 0 0 0-2.12L7.9 2.44A1.5 1.5 0 0 0 6.85 2H2.75a.75.75 0 0 0-.75.75Z"
      fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <circle cx="5.2" cy="5.2" r="1.1" fill="currentColor" />
  </svg>;
  return <svg className={`ref-icon ${kind}`} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M4.5 4.6v6.8M11.5 6.6c0 2.6-2.2 3.4-4.4 3.9-1.3.3-2.3.9-2.6 1.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="4.5" cy="3.2" r="1.7" fill="currentColor" />
    <circle cx="4.5" cy="12.8" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="11.5" cy="4.9" r="1.7" fill="currentColor" />
  </svg>;
}

function SectionIcon({ kind }: { kind: ReferenceSection }) {
  const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  return <svg className={`section-icon ${kind}`} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    {kind === 'branch' ? <>
      <rect x="1.5" y="2.5" width="13" height="9" rx="1.5" {...stroke} fill="currentColor" fillOpacity=".18" />
      <path d="M5 14h6M8 11.5V14" {...stroke} />
    </> : kind === 'remote' ? <path d="M4.6 12.5h7.2a2.7 2.7 0 0 0 .5-5.35A4.2 4.2 0 0 0 4.2 6.3a3.1 3.1 0 0 0 .4 6.2Z" {...stroke} fill="currentColor" fillOpacity=".18" />
    : kind === 'stash' ? <>
      <rect x="1.8" y="2.5" width="12.4" height="3.5" rx="1" {...stroke} fill="currentColor" fillOpacity=".18" />
      <path d="M2.8 6v6.5a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1V6M6.3 8.7h3.4" {...stroke} />
    </> : <>
      <path d="M2 2.75v4.1c0 .4.16.78.44 1.06l5.65 5.65a1.5 1.5 0 0 0 2.12 0l3.33-3.33a1.5 1.5 0 0 0 0-2.12L7.9 2.44A1.5 1.5 0 0 0 6.85 2H2.75a.75.75 0 0 0-.75.75Z"
        {...stroke} fill="currentColor" fillOpacity=".18" />
      <circle cx="5.2" cy="5.2" r="1.1" fill="currentColor" />
    </>}
  </svg>;
}

function TrackingArrow({ down = false }: { down?: boolean }) {
  return <svg viewBox="0 0 8 10" aria-hidden="true">
    <path d={down ? 'M4 0v9.2M.8 6 4 9.2 7.2 6' : 'M4 10V.8M.8 4 4 .8 7.2 4'} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function TrackingStatus({ tracking }: { tracking: Ref['tracking'] }) {
  if (!tracking) return null;
  if (tracking === 'gone') {
    return <span className="tracking-status gone" role="img" aria-label="Upstream branch is gone" title="Upstream branch is gone">⊘</span>;
  }
  const { ahead, behind } = tracking;
  if (!ahead && !behind) return null;
  const label = [ahead && `${ahead} ahead`, behind && `${behind} behind`].filter(Boolean).join(', ');
  return <span className="tracking-status" role="img" aria-label={`${label} of upstream`} title={`${label} of upstream`}>
    {behind > 0 && <span className="behind"><TrackingArrow down />{behind}</span>}
    {ahead > 0 && <span className="ahead"><TrackingArrow />{ahead}</span>}
  </span>;
}

function readExpandedFolders(path: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(`git-titan.expanded-folders.${path}`) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter((entry): entry is string => typeof entry === 'string'));
  } catch {
    // Use the default when storage is unavailable.
  }
  return new Set<string>();
}

function saveExpandedFolders(path: string, folders: ReadonlySet<string>) {
  try {
    localStorage.setItem(`git-titan.expanded-folders.${path}`, JSON.stringify([...folders]));
  } catch {
    // Keep the setting in memory for the current session.
  }
}

function StashSection({ stashes, selected, open, onOpenChange, onSelect, controls }: {
  stashes?: StashEntry[];
  selected?: StashEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (entry: StashEntry) => void;
  controls: StashControls;
}) {
  const { busy, run } = controls;

  return <details className="stash-section" open={open} onToggle={(event) => {
    const next = event.currentTarget.open;
    if (next !== open) onOpenChange(next);
  }}>
    <summary><SectionIcon kind="stash" />Stashes {stashes && <span>{stashes.length}</span>}</summary>
    <ResizableList pane="stash">
      {stashes?.length ? <ul className="stash-list">
        {stashes.map((entry) => <li key={`${entry.selector}:${entry.id}`} onContextMenu={(event) => controls.menu(event, entry)}>
          <button type="button" className="stash-select" aria-pressed={sameStash(selected, entry)} onClick={() => onSelect(entry)}>
            <code title={entry.id}>{entry.selector}</code>
            <span className="truncate" title={entry.summary}>{entry.summary}</span>
          </button>
          <div className="stash-actions">
            <button type="button" className="refresh-changes" disabled={busy} aria-label={`Apply ${entry.selector}`}
              onClick={() => void run({ kind: 'apply', selector: entry.selector, id: entry.id })}>Apply</button>
            <button type="button" className="refresh-changes" disabled={busy} aria-label={`Pop ${entry.selector}`}
              onClick={() => void run({ kind: 'pop', selector: entry.selector, id: entry.id })}>Pop</button>
            <button type="button" className="refresh-changes" disabled={busy} aria-label={`Remove ${entry.selector}`}
              onClick={() => controls.remove(entry)}>Remove</button>
          </div>
        </li>)}
      </ul> : null}
    </ResizableList>
  </details>;
}

function Sidebar({ repo, selected, selectedBranch, solo, stashes, selectedStash, actionForm, setActionForm, onSelect, onSelectStash, onBranchChanged, onMergeChanged, onSuccess, stashControls, onError }: {
  repo: Repository;
  selected: string;
  selectedBranch?: Ref;
  solo?: SoloTarget;
  stashes?: StashEntry[];
  selectedStash?: StashEntry;
  actionForm?: RepositoryForm;
  setActionForm: Dispatch<SetStateAction<RepositoryForm | undefined>>;
  onSelect: (ref: Ref, visible: boolean) => void;
  onSelectStash: (entry: StashEntry) => void;
  onBranchChanged: (repo: Repository, switched: boolean) => void;
  onMergeChanged: (repo: Repository | undefined, failed: boolean) => Promise<boolean>;
  onSuccess: (text: string) => void;
  stashControls: StashControls;
  onError: (error: string) => void;
}) {
  const form = actionForm;
  const branchName = form?.name ?? '';
  const [busy, setBusy] = useState(false);
  const [fetchingRemoteBranches, setFetchingRemoteBranches] = useState(false);
  const [merge, setMerge] = useState<BranchMerge>();
  const [branchToDelete, setBranchToDelete] = useState<BranchDeletion>();
  const [branchSelection, setBranchSelection] = useState<Set<string>>();
  const branchAnchor = useRef<string | undefined>(undefined);
  const [bulkDeletion, setBulkDeletion] = useState<BranchDeletion[]>();
  const [dropTarget, setDropTarget] = useState<string>();
  const [branchSearch, setBranchSearch] = useState('');
  const [openSections, setOpenSections] = useState(() => ({
    stash: readSectionOpen(repo.path, 'stash'),
    branch: readSectionOpen(repo.path, 'branch'),
    remote: readSectionOpen(repo.path, 'remote'),
    tag: readSectionOpen(repo.path, 'tag'),
  }));
  const [expandedFolders, setExpandedFolders] = useState(() => readExpandedFolders(repo.path));
  const [revealedBranch, setRevealedBranch] = useState<string>();
  // Expand once per checked-out branch, so its folders can still be collapsed afterwards.
  if (revealedBranch !== repo.branch) {
    setRevealedBranch(repo.branch);
    const parents = repo.branch.split('/').slice(0, -1);
    setExpandedFolders(new Set([...expandedFolders, ...parents.map((_, index) => `branch:${parents.slice(0, index + 1).join('/')}`)]));
  }
  const dragSource = useRef<string | null>(null);
  const currentBranchButton = useRef<HTMLButtonElement>(null);
  const available = new Set(repo.commits.map(({ id }) => id));
  const query = branchSearch.trim().toLowerCase();
  const groups = [{ label: 'Local branches', kind: 'branch' }, { label: 'Remote branches', kind: 'remote' }, { label: 'Tags', kind: 'tag' }] as const;
  const branchKey = (ref: Ref) => `${ref.kind}:${ref.name}:${ref.id}`;
  const deletableBranches = repo.refs.filter((ref) => ref.kind === 'remote' || (ref.kind === 'branch' && ref.name !== repo.branch));
  const selectedKeys = branchSelection ?? new Set(selectedBranch ? [branchKey(selectedBranch)] : []);
  const selectedBranches = deletableBranches.filter((ref) => selectedKeys.has(branchKey(ref)));

  function visibleBranchOrder() {
    function visibleRefs(folder: RefFolder, kind: 'branch' | 'remote'): Ref[] {
      return [
        ...folder.folders.flatMap((child) => query || expandedFolders.has(`${kind}:${child.path}`) ? visibleRefs(child, kind) : []),
        ...folder.refs,
      ];
    }
    return (['branch', 'remote'] as const).flatMap((kind) => openSections[kind] || query
      ? visibleRefs(buildRefTree(repo.refs.filter((ref) => ref.kind === kind && ref.name.toLowerCase().includes(query))), kind)
      : []);
  }

  function selectBranches(ref: Ref, event: MouseEvent) {
    const key = branchKey(ref);
    const additive = event.ctrlKey || event.metaKey;
    const next = new Set(additive ? selectedBranches.map(branchKey) : []);
    if (event.shiftKey) {
      const ordered = visibleBranchOrder();
      const anchor = branchAnchor.current ?? (selectedBranch && branchKey(selectedBranch));
      const start = ordered.findIndex((entry) => branchKey(entry) === anchor);
      const end = ordered.findIndex((entry) => branchKey(entry) === key);
      const range = start === -1 || end === -1 ? [ref] : ordered.slice(Math.min(start, end), Math.max(start, end) + 1);
      for (const entry of range) {
        if (entry.kind !== 'branch' || entry.name !== repo.branch) next.add(branchKey(entry));
      }
      if (start === -1) branchAnchor.current = key;
    } else {
      if (ref.kind !== 'branch' || ref.name !== repo.branch) {
        if (!next.delete(key)) next.add(key);
      }
      branchAnchor.current = key;
    }
    setBranchSelection(next);
  }

  function clearBranchSelection() {
    setBranchSelection(undefined);
    branchAnchor.current = undefined;
  }

  async function prepareBulkDeletion(refs: Ref[]) {
    if (busy || !refs.length) return;
    setBusy(true);
    try {
      const targets: BranchDeletion[] = [];
      for (const ref of refs) {
        if (ref.kind === 'branch') {
          targets.push({ kind: 'branch', name: ref.name, id: ref.id, force: false });
        } else if (ref.kind === 'remote') {
          const target = await window.titan.remoteBranchTarget(repo.path, ref.name);
          if (target.id !== ref.id) throw new Error(`${ref.name} changed. Review your selection before deleting.`);
          targets.push({ kind: 'remote', target });
        }
      }
      setBulkDeletion(targets);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => window.titan.onDeleteBranches((path, refs) => {
    if (path !== repo.path || busy) return;
    if (!refs.every((ref) => deletableBranches.some((entry) => branchKey(entry) === branchKey(ref)))) {
      onError('A selected branch changed. Review your selection before deleting.');
      return;
    }
    void prepareBulkDeletion(refs);
  }));

  async function confirmBulkDeletion(branches: BranchDeletion[]) {
    setBulkDeletion(undefined);
    setBusy(true);
    try {
      const result = await window.titan.deleteBranches(repo.path, branches);
      if ('repo' in result) onBranchChanged(result.repo, false);
      clearBranchSelection();
      if (result.deleted) onSuccess(`Deleted ${result.deleted} ${result.deleted === 1 ? 'branch' : 'branches'}.`);
      if ('repo' in result && result.unmerged.length) {
        setBulkDeletion(branches.flatMap((branch) => branch.kind === 'branch' && result.unmerged.includes(branch.name)
          ? [{ ...branch, force: true }] : []));
      }
      const errors = [...result.errors];
      if ('refreshError' in result) {
        errors.push(`Could not refresh references. Reopen the repository.\n${result.refreshError}`);
        if (result.unmerged.length) errors.push(`Unmerged branches still requiring force deletion: ${result.unmerged.join(', ')}.`);
      }
      if (errors.length) onError(errors.join('\n'));
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  useLayoutEffect(() => {
    const row = currentBranchButton.current;
    const list = row?.closest('.resizable-list-content');
    if (!row || !list || !openSections.branch || query) return;
    // Center the branch in its list, then move the sidebar itself only as far as needed.
    const rowBounds = row.getBoundingClientRect();
    const listBounds = list.getBoundingClientRect();
    list.scrollTop += rowBounds.top + rowBounds.height / 2 - (listBounds.top + listBounds.height / 2);
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [repo.branch, openSections.branch, query]);

  function toggleFolder(key: string) {
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      saveExpandedFolders(repo.path, next);
      return next;
    });
  }

  function setSectionOpen(section: ReferenceSection, open: boolean) {
    if (openSections[section] === open) return;
    setOpenSections((current) => ({ ...current, [section]: open }));
    saveSectionOpen(repo.path, section, open);
  }

  useEffect(() => window.titan.onRenameBranch((path, branch) => {
    if (path !== repo.path || busy) return;
    setActionForm({ mode: 'rename', oldName: branch, name: branch });
  }), [repo.path, busy, setActionForm]);

  useEffect(() => window.titan.onCreateBranchFrom((path, start) => {
    if (path !== repo.path || busy) return;
    setActionForm({ mode: 'create', name: '', start });
  }), [repo.path, busy, setActionForm]);

  useEffect(() => window.titan.onDeleteBranch((path, branch, kind) => {
    if (path !== repo.path || busy) return;
    if (kind === 'remote') {
      window.titan.remoteBranchTarget(path, branch).then((target) => setBranchToDelete({ kind, target }), (reason) => onError(message(reason)));
    } else if (branch !== repo.branch) {
      const ref = repo.refs.find((entry) => entry.kind === 'branch' && entry.name === branch);
      if (ref) setBranchToDelete({ kind, name: ref.name, id: ref.id, force: false });
    }
  }), [repo.path, repo.branch, repo.refs, busy, onError]);

  async function checkoutRemoteBranch(trackingName: string) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await window.titan.checkoutRemoteBranch(repo.path, trackingName);
      if ('repo' in result) {
        onBranchChanged(result.repo, true);
        onSuccess(result.created ? `Created ${result.branch} tracking ${trackingName}.` : `Switched to ${result.branch}.`);
      } else {
        onError(`Branch checked out. Reopen the repository to refresh its history.\n${result.refreshError}`);
      }
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => window.titan.onCheckoutRemoteBranch((path, branch) => {
    if (path === repo.path) void checkoutRemoteBranch(branch);
  }));

  async function confirmDeleteBranch(deletion: BranchDeletion) {
    setBranchToDelete(undefined);
    setBusy(true);
    try {
      const result = deletion.kind === 'remote' ? await window.titan.deleteRemoteBranch(repo.path, deletion.target)
        : await window.titan.deleteLocalBranch(repo.path, deletion.name, deletion.id, deletion.force);
      if ('unmerged' in result) {
        if (deletion.kind === 'branch') setBranchToDelete({ ...deletion, force: true });
        return;
      }
      if ('repo' in result) {
        onBranchChanged(result.repo, false);
        onSuccess(`Deleted ${deletion.kind === 'remote' ? deletion.target.trackingName : deletion.name}.`);
      } else {
        onError(`Branch deleted. Reopen the repository to refresh its references.\n${result.refreshError}`);
      }
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function changeBranch(action: () => Promise<RepositoryUpdate>, operation: 'switch' | 'create' | 'rename') {
    if (busy) return;
    setBusy(true);
    try {
      const result = await action();
      if (operation !== 'switch') {
        setActionForm((current) => current === form ? undefined : current);
      }
      if ('repo' in result) onBranchChanged(result.repo, operation !== 'rename');
      else onError(`Branch ${operation === 'rename' ? 'renamed' : 'switched'}. Reopen the repository to refresh its history.\n${result.refreshError}`);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function openBranchMenu(event: MouseEvent, branch: string, kind: 'branch' | 'remote') {
    event.preventDefault();
    if (busy) return;
    try {
      await window.titan.branchMenu(repo.path, branch, kind, solo?.kind === kind && solo.name === branch);
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function openBulkBranchMenu(event: MouseEvent, target: BulkBranchMenuTarget) {
    event.preventDefault();
    if (busy) return;
    try {
      await window.titan.bulkBranchMenu(repo.path, target);
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function openRemoteBranchesMenu(event: MouseEvent) {
    event.preventDefault();
    if (busy) return;
    try {
      await window.titan.remoteBranchesMenu(repo.path);
    } catch (reason) {
      onError(message(reason));
    }
  }

  async function fetchRemoteBranches() {
    if (busy) return;
    setBusy(true);
    setFetchingRemoteBranches(true);
    try {
      const result = await window.titan.fetchRemoteBranches(repo.path);
      if ('repo' in result) onBranchChanged(result.repo, false);
      const errors = [...result.errors];
      if ('refreshError' in result) errors.push(`Could not refresh references.\n${result.refreshError}`);
      if (errors.length) onError(errors.join('\n'));
      else onSuccess('Fetch complete.');
    } catch (reason) {
      onError(message(reason));
    } finally {
      setFetchingRemoteBranches(false);
      setBusy(false);
    }
  }

  useEffect(() => window.titan.onFetchRemoteBranches((path) => {
    if (path === repo.path) void fetchRemoteBranches();
  }));

  function submitBranch() {
    const name = branchName.trim();
    if (!name || !form) return;
    if (form.mode === 'rename') {
      if (name !== form.oldName) void changeBranch(() => window.titan.renameBranch(repo.path, form.oldName, name), 'rename');
    } else {
      const { start } = form;
      void changeBranch(() => window.titan.switchBranch(repo.path, name, true, start), 'create');
    }
  }

  function endBranchDrag() {
    dragSource.current = null;
    setDropTarget(undefined);
  }

  async function confirmMerge(pending: BranchMerge, squash = false) {
    setMerge(undefined);
    setBusy(true);
    try {
      const { source, destination, currentBranch } = pending;
      const result = await window.titan.mergeBranches(repo.path, source, destination, currentBranch, squash);
      const conflicted = await onMergeChanged('repo' in result ? result.repo : undefined, Boolean(result.error));
      if (result.error) {
        if (!conflicted) onError(result.error);
      }
      else if ('refreshError' in result) onError(`Merge finished. Reopen the repository to refresh its history.\n${result.refreshError}`);
      else onSuccess(squash ? `Finished squash merge from ${source}.` : `Finished merging ${source} into ${destination}.`);
    } catch (reason) {
      onError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  function renderRef(ref: Ref, depth: number) {
        const local = ref.kind === 'branch';
        const branch = ref.kind !== 'tag';
        const current = local && ref.name === repo.branch;
        const checked = branch && !current && selectedKeys.has(branchKey(ref));
        const visible = available.has(ref.id);
        const soloed = branch && solo?.kind === ref.kind && solo.name === ref.name;
        return <button className={soloed ? 'reference soloed' : 'reference'} key={ref.name} style={depth ? { paddingLeft: 13 + depth * 14 } : undefined}
          aria-label={ref.name} ref={current ? currentBranchButton : undefined} type="button" data-merge-target={local && dropTarget === ref.name ? '' : undefined}
          disabled={branch ? busy : !visible} aria-current={(current || (!branch && ref.id === selected)) ? 'true' : undefined}
          aria-pressed={branch && !current ? checked : undefined}
          title={local ? `${ref.name} · ${current ? 'Current branch' : 'Double-click or press Enter to switch'} · Drag onto a local branch to merge`
            : branch ? `${ref.name} · Double-click or press Enter to check out${visible ? '' : ' · Outside the loaded history'}`
              : visible ? ref.name : `${ref.name} is outside the loaded history`}
          draggable={local && !busy && !(checked && selectedBranches.length > 1)}
          onDragStart={local ? (event) => {
            dragSource.current = ref.name;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData(branchDragType, ref.name);
          } : undefined}
          onDragEnd={local ? endBranchDrag : undefined}
          onDragOver={local ? (event) => {
            if (busy || !dragSource.current || dragSource.current === ref.name || !event.dataTransfer.types.includes(branchDragType)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setDropTarget(ref.name);
          } : undefined}
          onDragLeave={local ? (event) => {
            if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
            setDropTarget((target) => target === ref.name ? undefined : target);
          } : undefined}
          onDrop={local ? (event) => {
            const source = event.dataTransfer.getData(branchDragType);
            if (busy || !source || source !== dragSource.current || source === ref.name) return;
            event.preventDefault();
            setMerge({ source, destination: ref.name, currentBranch: repo.branch });
            endBranchDrag();
          } : undefined}
          onClick={(event) => {
            if (branch && (event.ctrlKey || event.metaKey || event.shiftKey)) {
              selectBranches(ref, event);
              return;
            }
            clearBranchSelection();
            if (branch) branchAnchor.current = branchKey(ref);
            if (local && event.detail === 0 && !current) void changeBranch(() => window.titan.switchBranch(repo.path, ref.name, false), 'switch');
            else if (ref.kind === 'remote' && event.detail === 0) void checkoutRemoteBranch(ref.name);
            else onSelect(ref, visible);
          }}
          onDoubleClick={branch ? (event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (local && !current) void changeBranch(() => window.titan.switchBranch(repo.path, ref.name, false), 'switch');
            else if (ref.kind === 'remote') void checkoutRemoteBranch(ref.name);
          } : undefined}
          onContextMenu={ref.kind === 'tag' ? undefined : (event) => {
            if (checked && selectedBranches.length > 1) {
              void openBulkBranchMenu(event, { kind: 'selection', refs: selectedBranches });
            } else {
              if (branchSelection && !checked) {
                setBranchSelection(new Set(current ? [] : [branchKey(ref)]));
                branchAnchor.current = branchKey(ref);
              }
              void openBranchMenu(event, ref.name, local ? 'branch' : 'remote');
            }
          }}>
          <RefIcon kind={ref.kind} />
          <span className="truncate">{depth ? ref.name.slice(ref.name.lastIndexOf('/') + 1) : ref.name}</span>
          {soloed && <span className="solo-pill" role="img" aria-label="Soloed in commit history" title="Soloed in commit history">Solo</span>}
          <TrackingStatus tracking={ref.tracking} />
          {current && <span className="head-dot" aria-hidden="true" />}
        </button>;
  }

  function renderFolder(folder: RefFolder, kind: 'branch' | 'remote', depth: number): ReactNode[] {
    return [
      ...folder.folders.map((child) => {
        const key = `${kind}:${child.path}`;
        const expanded = Boolean(query) || expandedFolders.has(key);
        const holdsCurrent = kind === 'branch' && repo.branch.startsWith(`${child.path}/`);
        return <Fragment key={`folder:${child.path}`}>
          <button type="button" className="reference ref-folder" aria-expanded={expanded}
            title={holdsCurrent && !expanded ? `${child.path} · Contains the current branch` : child.path}
            style={{ paddingLeft: 13 + depth * 14 }} onClick={() => { if (!query) toggleFolder(key); }}
            onContextMenu={(event) => void openBulkBranchMenu(event, { kind: 'folder', section: kind, path: child.path })}>
            <FolderIcon open={expanded} />
            <span className="truncate">{child.name}</span>
            {holdsCurrent && !expanded && <span className="head-dot" aria-hidden="true" />}
          </button>
          {expanded && renderFolder(child, kind, depth + 1)}
        </Fragment>;
      }),
      ...folder.refs.map((ref) => renderRef(ref, depth)),
    ];
  }

  return <aside className="sidebar" aria-label="Repository references">
    <div className="pane-heading">References</div>
    <div className="branch-search">
      <input type="search" aria-label="Search branches" placeholder="Search branches…" value={branchSearch}
        onChange={(event) => setBranchSearch(event.currentTarget.value)} />
    </div>
    {bulkDeletion && <Popup heading={bulkDeletion.some((branch) => branch.kind === 'branch' && branch.force) ? 'Force delete branches?' : 'Delete selected branches?'}
      onDismiss={() => setBulkDeletion(undefined)} actions={<>
        <button type="button" className="open-button secondary" autoFocus onClick={() => setBulkDeletion(undefined)}>Cancel</button>
        <button type="button" className="open-button danger-button" onClick={() => void confirmBulkDeletion(bulkDeletion)}>
          {bulkDeletion.some((branch) => branch.kind === 'branch' && branch.force) ? 'Force delete' : 'Delete'} {bulkDeletion.length} {bulkDeletion.length === 1 ? 'branch' : 'branches'}
        </button>
      </>}>
      {bulkDeletion.some((branch) => branch.kind === 'branch' && branch.force)
        ? 'These local branches are not fully merged. Force deleting them can make unmerged commits harder to recover.'
        : 'Delete the following branches? Remote branches will be deleted from their remote servers. The current local branch is excluded.'}
      <ul className="bulk-deletion-list">{bulkDeletion.map((branch) => <li key={branch.kind === 'branch' ? `local:${branch.name}` : `remote:${branch.target.trackingName}`}>
        {branch.kind === 'branch' ? `${branch.name} (local)` : `${branch.target.ref.slice('refs/heads/'.length)} (remote: ${branch.target.remote})`}
      </li>)}</ul>
    </Popup>}
    {merge && <Popup heading="Merge branches" onDismiss={() => setMerge(undefined)} actions={<>
      <button type="button" className="open-button secondary" autoFocus onClick={() => setMerge(undefined)}>Cancel</button>
      <button type="button" className="open-button secondary" onClick={() => void confirmMerge(merge, true)}>Squash merge</button>
      <button type="button" className="open-button" onClick={() => void confirmMerge(merge)}>Merge</button>
    </>}>
      Merge <strong>{merge.source}</strong> into <strong>{merge.destination}</strong>?
      {merge.currentBranch !== merge.destination && <> Git Titan will check out <strong>{merge.destination}</strong> first.</>}
    </Popup>}
    {branchToDelete && <Popup heading={branchToDelete.kind === 'remote' ? 'Delete remote branch?'
      : branchToDelete.force ? 'Force delete local branch?' : 'Delete local branch?'}
      onDismiss={() => setBranchToDelete(undefined)} actions={<>
        <button type="button" className="open-button secondary" autoFocus onClick={() => setBranchToDelete(undefined)}>Cancel</button>
        <button type="button" className="open-button danger-button" onClick={() => void confirmDeleteBranch(branchToDelete)}>
          {branchToDelete.kind === 'branch' && branchToDelete.force ? 'Force delete branch' : 'Delete branch'}
        </button>
      </>}>
      {branchToDelete.kind === 'remote' ? <>Delete <strong>{branchToDelete.target.ref.slice('refs/heads/'.length)}</strong> from remote <strong>{branchToDelete.target.remote}</strong>?</>
        : branchToDelete.force ? <><strong>{branchToDelete.name}</strong> is not fully merged. Force deleting it can make unmerged commits harder to recover.</>
          : <>Delete the local branch <strong>{branchToDelete.name}</strong>?</>}
    </Popup>}
    {form && <form className="branch-form" onSubmit={(event) => { event.preventDefault(); submitBranch(); }}>
      <label>{form.mode === 'rename' ? 'New branch name' : 'Branch name'}
        <input key={`${form.mode}:${form.mode === 'create' && form.start ? `${form.start.kind}:${form.start.name}` : ''}`} type="text" autoFocus required value={branchName} disabled={busy}
          onFocus={(event) => { if (form.mode === 'rename') event.currentTarget.select(); }}
          onChange={(event) => setActionForm({ ...form, name: event.target.value })} />
      </label>
      {form.mode === 'create' && form.start && <p className="branch-form-start">
        From {form.start.kind === 'commit'
          ? <><code>{form.start.name.slice(0, 7)}</code> {repo.commits.find(({ id }) => id === form.start?.name)?.subject}</>
          : <strong>{form.start.name}</strong>}
      </p>}
      <div>
        <button className="refresh-changes" type="button" disabled={busy} onClick={() => setActionForm(undefined)}>Cancel</button>
        <button className="refresh-changes" type="submit" disabled={busy || !branchName.trim() || (form.mode === 'rename' && branchName.trim() === form.oldName)}>
          {form.mode === 'rename' ? 'Rename' : 'Create'}
        </button>
      </div>
    </form>}
    {groups.map(({ label, kind }) => {
      const refs = repo.refs.filter((ref) => ref.kind === kind && (kind === 'tag' || ref.name.toLowerCase().includes(query)));
      const currentWithoutCommits = kind === 'branch' && !repo.head && repo.branch.toLowerCase().includes(query) ? repo.branch : '';
      const count = refs.length + Number(Boolean(currentWithoutCommits));
      const open = openSections[kind] || (kind !== 'tag' && Boolean(query));
      return <Fragment key={kind}>{kind === 'tag' && <StashSection stashes={stashes} selected={selectedStash} open={openSections.stash}
        onOpenChange={(open) => setSectionOpen('stash', open)} onSelect={onSelectStash} controls={stashControls} />}
      <details open={open} onToggle={(event) => {
        const element = event.currentTarget;
        const searching = kind !== 'tag' && Boolean(query);
        if (element.open !== openSections[kind] && !(searching && element.open)) setSectionOpen(kind, element.open);
        // A toggle event can arrive after a search has re-rendered the section; keep the DOM in step with it.
        if (searching && !element.open) element.open = true;
      }}>
        <summary onContextMenu={kind !== 'branch' ? (event) => void openRemoteBranchesMenu(event) : undefined}>
          <SectionIcon kind={kind} />{label}<span>{kind !== 'branch' && fetchingRemoteBranches ? 'Fetching…' : count}</span>
        </summary>
        <ResizableList pane={kind}>
          {query && kind !== 'tag' && count === 0 && <p className="panel-note">No matching {label.toLowerCase()}.</p>}
          {currentWithoutCommits && <button ref={currentBranchButton} type="button" className="reference" aria-current="true" title="Current branch · No commits yet"
            onContextMenu={(event) => void openBranchMenu(event, currentWithoutCommits, 'branch')}>
            <RefIcon kind="branch" />
            <span className="truncate">{currentWithoutCommits}</span>
            <span className="head-dot" role="img" aria-label="Current branch" />
          </button>}
          {kind === 'tag' ? refs.map((ref) => renderRef(ref, 0)) : renderFolder(buildRefTree(refs), kind, 0)}
        </ResizableList>
      </details></Fragment>;
    })}
  </aside>;
}

function History({ repo, solo, onExitSolo, stashes, selected, localFiles, lineStats, covered, pullSources, loadingSources, onLoadSources, onSelect, onCommitMenu, onSelectStash, onStashMenu }: {
  repo: Repository;
  solo?: { target: SoloTarget; loading: boolean };
  onExitSolo: () => void;
  stashes?: StashEntry[];
  selected: HistorySelection;
  localFiles?: number;
  lineStats?: LocalLineStats;
  covered: boolean;
  pullSources: ReadonlyMap<string, PullRequestSource>;
  loadingSources: boolean;
  onLoadSources: () => void;
  onSelect: (id: string | null) => void;
  onCommitMenu: (event: MouseEvent, id: string, branch?: string) => void;
  onSelectStash: (entry: StashEntry) => void;
  onStashMenu: (event: MouseEvent, entry: StashEntry) => void;
}) {
  const entries = useMemo(() => historyEntries(repo.commits, stashes ?? []), [repo.commits, stashes]);
  const graph = useMemo(() => layoutGraph(entries.map((entry) => entry.kind === 'commit' ? entry.commit
    : { id: entry.stash.id, parents: entry.stash.base ? [entry.stash.base] : [] }), (id) => pullSources.get(id)?.sourceCommitId), [entries, pullSources]);
  const changeSummary = useId();
  const selectedStash = selected && typeof selected === 'object' ? selected : undefined;
  const badges = useMemo(() => {
    const byCommit = new Map<string, Map<string, HistoryBadge>>();
    const remoteNames = [...repo.remotes].sort((a, b) => b.length - a.length);
    for (const ref of repo.refs) {
      const labels = byCommit.get(ref.id) ?? new Map<string, HistoryBadge>();
      byCommit.set(ref.id, labels);
      if (ref.kind === 'tag') {
        labels.set(`tag:${ref.name}`, { kind: 'tag', name: ref.name });
        continue;
      }

      const remote = ref.kind === 'remote' && remoteNames.find((name) => ref.name.startsWith(`${name}/`));
      const name = ref.kind === 'remote' ? ref.name.slice(remote ? remote.length + 1 : ref.name.indexOf('/') + 1) : ref.name;
      const key = `branch:${name}`;
      const existing = labels.get(key);
      const badge = existing?.kind === 'branch' ? existing : { kind: 'branch' as const, name, local: false, remotes: [] };
      if (ref.kind === 'branch') badge.local = true;
      else badge.remotes.push(ref.name);
      labels.set(key, badge);
    }
    return byCommit;
  }, [repo.refs, repo.remotes]);
  const [graphHover, setGraphHover] = useState<GraphHover>(null);
  const describeLane = useCallback((laneChains: number[]) => {
    const describeChain = (color: number) => {
      const chain = graph.chains[color];
      if (!chain) return undefined;
      const stash = stashes?.find((entry) => entry.id === chain.tip);
      if (stash) return { name: stash.selector, kind: 'stash' };
      const names = [...(badges.get(chain.tip)?.values() ?? [])].filter((badge) => badge.kind === 'branch').map((badge) => badge.name);
      if (names.length > 0) return { names, kind: 'branch' };
      const merge = chain.mergedBy ? repo.commits.find((commit) => commit.id === chain.mergedBy) : undefined;
      const merged = chain.mergedBy && (pullSources.get(chain.mergedBy)?.branch ?? (merge && mergedBranchName(merge.subject)));
      return { name: merged || `tip ${chain.tip.slice(0, 7)}`, kind: chain.mergedBy ? 'merged' : 'unnamed' };
    };
    const [own, ...others] = laneChains.map(describeChain).filter((entry) => entry !== undefined);
    if (!own) return 'Branch';
    // Shared history also lists the named branches that grew out of it; merged and unnamed ones would only add noise.
    const branches = [...new Set([own, ...others].flatMap((entry) => entry.kind === 'branch' ? entry.names! : []))]
      .sort((a, b) => Number(b === repo.branch) - Number(a === repo.branch));
    const shown = branches.slice(0, 4).join(', ') + (branches.length > 4 ? ` +${branches.length - 4} more` : '');
    if (own.kind === 'stash') return `Stash ${own.name}`;
    if (own.kind !== 'branch' && branches.length > 0) return `${own.kind === 'merged' ? 'Merged branch' : 'Branch'} ${own.name}, in ${shown}`;
    if (own.kind === 'merged') return `Merged branch ${own.name}`;
    if (own.kind === 'unnamed') return `Unnamed branch (${own.name})`;
    return `${branches.length === 1 ? 'Branch' : 'Branches'} ${shown}`;
  }, [graph, stashes, badges, repo.commits, repo.branch, pullSources]);

  return <section className={solo ? 'history soloing' : 'history'} aria-label={solo ? `Commit history of ${solo.target.name}` : 'Commit history'} inert={covered}>
    <div className="pane-heading">
      {solo ? <span className="solo-title" title={`Showing only the history of ${solo.target.kind === 'remote' ? 'remote branch' : 'branch'} ${solo.target.name}`}>
        <span className="solo-pill">Solo</span>
        <RefIcon kind={solo.target.kind} />
        <span className="truncate">{solo.target.name}</span>
      </span> : <span>Commit history</span>}
      <span className="pane-heading-actions">
        {repo.remotes.length > 0 && <button type="button" className="refresh-changes" disabled={loadingSources} onClick={onLoadSources}
          title="Look up source branches for merged GitHub pull requests">{loadingSources ? 'Loading PR sources…' : 'Load GitHub PR sources'}</button>}
        {solo && <button type="button" className="refresh-changes solo-exit" onClick={onExitSolo} title="Stop soloing and show every branch">Show all branches</button>}
      </span>
    </div>
    <div className="history-scroll">
      <HistoryColumns key={repo.path} repository={repo.path} graphWidth={graph.width}>
        <button type="button" className="graph-work-row columns"
          aria-label="Local Changes" aria-describedby={localFiles === undefined ? undefined : changeSummary} aria-pressed={selected === null} onClick={() => onSelect(null)}>
          <span className="history-cell" aria-hidden="true"><span className="graph-entry-icon" style={{ width: graph.width }}><span className="local-node" /></span></span>
          <span className="history-cell"><span className="commit-summary">
            <span className="truncate" data-history-value="">Local Changes</span>
            {localFiles !== undefined && <span id={changeSummary} className="graph-changes-summary" title="Net line changes, including untracked text files.">
              <span>{localFiles} {localFiles === 1 ? 'file' : 'files'}</span>
              {lineStats && <>
                <span className="lines-added" title="Lines added">+{lineStats.added}</span>
                <span className="lines-removed" title="Lines removed">−{lineStats.removed}</span>
              </>}
            </span>}
          </span></span><span /><span /><span />
        </button>
        {repo.commits.length === 0 && <p className="panel-note">{solo?.loading ? `Loading ${solo.target.name} history…` : 'This repository has no commits yet.'}</p>}
        {entries.map((historyEntry, index) => {
          if (historyEntry.kind === 'stash') {
            const entry = historyEntry.stash;
            return <button type="button" key={`${entry.selector}:${entry.id}`} data-stash-selector={entry.selector}
              className="graph-work-row stash-row columns" aria-pressed={sameStash(selectedStash, entry)}
              onClick={() => onSelectStash(entry)} onContextMenu={(event) => onStashMenu(event, entry)}>
              <span className="history-cell"><GraphCell row={graph.rows[index]} width={graph.width} stash highlight={graphHighlight(graph.rows[index], graphHover)} describe={describeLane} onHover={setGraphHover} /></span>
              <span className="history-cell"><span className="commit-summary"><SectionIcon kind="stash" /><code className="stash-selector" data-history-value="">{entry.selector}</code><span className="truncate" data-history-value="">{entry.summary}</span></span></span>
              <span />
              <time className="history-cell row-meta" dateTime={entry.date}><span data-history-value="">{shortDate.format(new Date(entry.date))}</span></time>
              <code className="history-cell row-meta"><span data-history-value={entry.id}>{entry.id.slice(0, 7)}</span></code>
            </button>;
          }
          const { commit } = historyEntry;
          const labels = [...(badges.get(commit.id)?.values() ?? [])];
          const pullSource = pullSources.get(commit.id);
          const sourceBranch = commit.squashSource ?? pullSource?.branch;
          const source = sourceBranch && `${commit.squashSource ? 'Squashed from' : 'From'} ${sourceBranch}`;
          const sourceId = graph.connectedSources.get(commit.id);
          return <button type="button" key={commit.id} data-commit-id={commit.id} className="commit-row columns"
            aria-pressed={selected === commit.id} onClick={() => onSelect(commit.id)} onContextMenu={(event) => onCommitMenu(event, commit.id)}>
            <span className="history-cell"><GraphCell row={graph.rows[index]} width={graph.width} highlight={graphHighlight(graph.rows[index], graphHover)} describe={describeLane} onHover={setGraphHover} /></span>
            <span className="history-cell"><span className="commit-summary">
              {labels.slice(0, 2).map((badge) => {
                if (badge.kind === 'tag') return <span key={`tag:${badge.name}`} className="ref-label tag" title={badge.name}>{badge.name}</span>;
                const hasRemote = badge.remotes.length > 0;
                const kind = badge.local ? hasRemote ? 'both' : 'local' : 'remote';
                const title = [badge.local && `Local ${badge.name}`, hasRemote && `Remote ${badge.remotes.join(', ')}`].filter(Boolean).join(' · ');
                return <span key={`branch:${badge.name}`} className={`ref-label branch-badge ${kind}`} title={title}
                  onContextMenu={(event) => { event.stopPropagation(); onCommitMenu(event, commit.id, badge.name); }}>
                  {badge.local && <span className="branch-badge-icon local" role="img" aria-label="Local branch" />}
                  {hasRemote && <span className="branch-badge-icon remote" role="img" aria-label="Remote branch" />}
                  <span className="truncate">{badge.name}</span>
                </span>;
              })}
              {labels.length > 2 && <span className="more-refs" title={labels.slice(2).map((badge) => badge.name).join(', ')}>+{labels.length - 2}</span>}
              {source && <span className="ref-label source-label" title={[source, pullSource && `${pullSource.repository} #${pullSource.number}`,
                sourceId && `Source commit ${sourceId.slice(0, 7)}`].filter(Boolean).join(' · ')}
                onContextMenu={(event) => { event.stopPropagation(); onCommitMenu(event, commit.id, sourceBranch); }}>{source}</span>}
              <span className="truncate" data-history-value="">{commit.subject || '(no subject)'}</span>
            </span></span>
            <span className="history-cell row-meta"><span className="author-cell" data-history-value={commit.author}>
              <Avatar repository={repo.path} name={commit.author} email={commit.email} />{commit.author}</span></span>
            <time className="history-cell row-meta" dateTime={commit.date}><span data-history-value="">{shortDate.format(new Date(commit.date))}</span></time>
            <code className="history-cell row-meta"><span data-history-value={commit.id}>{commit.id.slice(0, 7)}</span></code>
          </button>;
        })}
        {repo.hasOlderCommits && <p className="panel-note">Showing the latest {repo.commits.length} commits.</p>}
      </HistoryColumns>
    </div>
    {graphHover && <div className="graph-tooltip" role="tooltip" style={{ left: graphHover.x + 12, top: graphHover.y + 14 }}>{graphHover.text}</div>}
  </section>;
}

function FileDiff({ path, file, conflict, onClose, onDiscard, onDiscardHunk, onStageHunk }: {
  path: string;
  file: FileSelection;
  conflict?: ReactNode;
  onClose: () => void;
  onDiscard?: () => void;
  onDiscardHunk?: SelectHunk;
  onStageHunk?: SelectHunk;
}) {
  const [wholeFile, setWholeFile] = useState(false);
  const group = 'stashId' in file ? file.stashGroup : 'group' in file ? file.group : undefined;
  const closeLabel = conflict ? 'Close conflict resolver' : 'Close diff';
  const loadPatch = useCallback((automatic?: boolean) => 'stashId' in file ? window.titan.stashDiff(path, file.stashId, file.stashGroup, file.index, wholeFile)
    : 'group' in file ? window.titan.localDiff(path, file.group, file.path, wholeFile, automatic) : window.titan.diff(path, file.commitId, file.index, wholeFile),
  [path, file, wholeFile]);
  return <section className="diff" aria-label={conflict ? 'Conflict resolver' : 'Diff viewer'}>
    <div className="pane-heading diff-heading">
      <span className="truncate" title={file.path}>{file.path}{group && <small className={conflict ? 'conflict-label' : 'diff-group'}>{conflict ? 'Conflict' : group}</small>}</span>
      {onDiscard && <button type="button" className="refresh-changes danger-button" onClick={onDiscard}>Discard changes…</button>}
      {!conflict && <button type="button" className="refresh-changes diff-toggle" onClick={() => setWholeFile(!wholeFile)}>
        {wholeFile ? 'Show changes only' : 'Show whole file'}
      </button>}
      <button type="button" className="close-icon close-diff" aria-label={closeLabel} aria-keyshortcuts="Escape"
        title={`${closeLabel} (Esc)`} autoFocus onClick={onClose} />
    </div>
    {conflict ?? <Patch key={String(wholeFile)} load={loadPatch} wholeFile={wholeFile} live={'group' in file}
      onDiscardHunk={onDiscardHunk} onStageHunk={onStageHunk} stageLabel={group === 'staged' ? 'Unstage' : 'Stage'} />}
  </section>;
}

function ImageVersion({ label, source }: { label: string; source: string }) {
  const [failedSource, setFailedSource] = useState<string>();
  return <figure>
    <figcaption>{label}</figcaption>
    {failedSource === source ? <p className="panel-note">Image preview unavailable.</p>
      : <img src={source} alt={`${label} image`} onError={() => setFailedSource(source)} />}
  </figure>;
}

function Patch({ load, wholeFile, live = false, onDiscardHunk, onStageHunk, stageLabel = 'Stage' }: {
  load: (automatic?: boolean) => Promise<FileDiff>;
  wholeFile: boolean;
  live?: boolean;
  onDiscardHunk?: SelectHunk;
  onStageHunk?: SelectHunk;
  stageLabel?: 'Stage' | 'Unstage';
}) {
  const [diff, setDiff] = useState<FileDiff>();
  const [error, setError] = useState('');
  const [lineLimit, setLineLimit] = useState(5_000);
  const [selection, setSelection] = useState<{ patch: string; hunks: Map<string, number[]> }>();
  const canDiscardHunks = Boolean(onDiscardHunk || onStageHunk);
  const hunks = useMemo(() => {
    if (!canDiscardHunks) return;
    if (wholeFile) return typeof diff === 'object' && 'text' in diff ? diff.hunks : undefined;
    return typeof diff === 'string' ? parseTextHunks(diff)?.hunks : undefined;
  }, [canDiscardHunks, diff, wholeFile]);
  useEffect(() => {
    let active = true;
    let loading = false;
    setDiff(undefined);
    setError('');

    async function refresh(automatic = false) {
      if (loading) return;
      loading = true;
      try {
        const value = await load(automatic);
        if (active) {
          setDiff((current) => {
            if (typeof current !== 'object' || typeof value !== 'object') return value;
            if ('text' in current && 'text' in value) {
              return current.text === value.text && current.hunks.length === value.hunks.length &&
                current.hunks.every((hunk, index) => hunk.start === value.hunks[index].start && hunk.text === value.hunks[index].text)
                ? current : value;
            }
            return !('text' in current) && !('text' in value) && current.before === value.before && current.after === value.after ? current : value;
          });
          setError('');
        }
      } catch (reason) {
        if (active) setError(message(reason));
      } finally {
        loading = false;
      }
    }

    void refresh();
    if (!live) return () => { active = false; };

    function refreshVisible() {
      if (!document.hidden) void refresh(true);
    }
    const timer = window.setInterval(refreshVisible, repositoryRefreshInterval);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [load, live]);

  if (error) return <ErrorMessage message={error} />;
  if (typeof diff === 'object' && !('text' in diff)) return <div className="image-diff">
    {diff.before && <ImageVersion label="Before" source={diff.before} />}
    {diff.after && <ImageVersion label="After" source={diff.after} />}
  </div>;
  const patch = typeof diff === 'object' ? diff.text : diff;
  if (!patch) return <p className="panel-note">{patch === undefined ? 'Loading diff…' : 'No patch to display.'}</p>;
  const selectedHunks = selection?.patch === patch ? selection.hunks : undefined;
  const toggleLine = (hunk: string, offset: number, checked: boolean) => {
    setSelection((current) => {
      const hunks = new Map(current?.patch === patch ? current.hunks : undefined);
      const selected = hunks.get(hunk) ?? [];
      const updated = checked ? [...selected, offset] : selected.filter((line) => line !== offset);
      if (updated.length) hunks.set(hunk, updated);
      else hunks.delete(hunk);
      return { patch, hunks };
    });
  };
  // ponytail: render large whole-file diffs in batches so opening one stays responsive.
  const characterLimit = wholeFile ? patch.length : 500_000;
  const visiblePatch = patch.slice(0, characterLimit);
  const lines = visiblePatch.replace(/\n$/, '').split('\n', lineLimit + 1);
  const moreLines = lines.length > lineLimit;
  const completeLines = lines.length - Number(visiblePatch.length < patch.length && !visiblePatch.endsWith('\n'));
  const visibleHunks = new Map(hunks?.filter(({ end }) => end <= Math.min(lineLimit, completeLines)).map((hunk) => [hunk.start, hunk]));
  let oldLine = 0;
  let newLine = 0;
  let oldEnd = 0;
  let newEnd = 0;
  let activeHunk: TextDiffHunk | undefined;
  let pendingHunkAction = false;
  return <pre aria-label={wholeFile ? 'Whole-file diff' : 'File diff'} className="patch"><code>{lines.slice(0, lineLimit).map((line, lineIndex) => {
    if (activeHunk?.end === lineIndex) activeHunk = undefined;
    const nextHunk = visibleHunks.get(lineIndex);
    if (nextHunk) {
      activeHunk = nextHunk;
      pendingHunkAction = true;
    }
    const hunk = hunkHeader.exec(line);
    let before: number | undefined;
    let after: number | undefined;
    let tone = '';
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldEnd = oldLine + Number(hunk[2] ?? 1);
      newEnd = newLine + Number(hunk[4] ?? 1);
      if (wholeFile ? visibleHunks.size > 0 : visibleHunks.has(lineIndex + 1)) return null;
      tone = 'hunk';
    } else if (line[0] === '-' && oldLine < oldEnd) {
      before = oldLine++;
      tone = 'deletion';
    } else if (line[0] === '+' && newLine < newEnd) {
      after = newLine++;
      tone = 'addition';
    } else if ((line[0] === ' ' || !line) && oldLine < oldEnd && newLine < newEnd) {
      before = oldLine++;
      after = newLine++;
    }
    const diffLine = Boolean(line) && (before !== undefined || after !== undefined);
    const currentHunk = activeHunk;
    const selected = currentHunk ? selectedHunks?.get(currentHunk.text) : undefined;
    const offset = currentHunk ? lineIndex - currentHunk.start + 1 : undefined;
    const checked = offset !== undefined && selected?.includes(offset);
    const lineLabel = tone === 'addition' ? `Select added line ${after}` : tone === 'deletion' ? `Select removed line ${before}` : undefined;
    const discardableHunk = lineLabel && pendingHunkAction ? currentHunk : undefined;
    if (discardableHunk) pendingHunkAction = false;
    return <Fragment key={lineIndex}>
      {discardableHunk && <span className="hunk hunk-controls">
        <span className="patch-text" title={discardableHunk.header}>{discardableHunk.header}</span>
        <span className="hunk-buttons">
          {onStageHunk && <button type="button" className={`refresh-changes hunk-button${stageLabel === 'Stage' ? ' stage-hunk' : ''}`}
            onClick={() => onStageHunk(discardableHunk.text, selected)}>{`${stageLabel} ${selected ? 'Selected Lines' : 'Hunk'}`}</button>}
          {onDiscardHunk && <button type="button" className="refresh-changes danger-button hunk-button discard-hunk"
            onClick={() => onDiscardHunk(discardableHunk.text, selected)}>{selected ? 'Discard Selected Lines' : 'Discard Hunk'}</button>}
        </span>
      </span>}
      <span className={`patch-row ${tone}`} data-selected={checked ? '' : undefined}>
        <span className="patch-number" title={before !== undefined ? `Old line ${before}` : undefined}>{before}</span>
        <span className="patch-number" title={after !== undefined ? `New line ${after}` : undefined}>{after}</span>
        <span className="patch-text">
          {diffLine && <span className="patch-sign" aria-hidden="true">{line[0]}</span>}
          {visibleHunks.size > 0 && (before !== undefined || after !== undefined || currentHunk) && <span className="patch-line-select">
            {lineLabel && currentHunk && offset !== undefined && <input type="checkbox" aria-label={lineLabel} checked={Boolean(checked)}
              onChange={(event) => toggleLine(currentHunk.text, offset, event.currentTarget.checked)} />}
          </span>}
          {diffLine ? line.slice(1) : line}
        </span>
      </span>
    </Fragment>;
  })}</code>
    {wholeFile && moreLines && <button type="button" className="refresh-changes patch-note" onClick={() => setLineLimit(lineLimit + 5_000)}>Show more lines</button>}
    {!wholeFile && (moreLines || patch.length > characterLimit) && <span className="patch-note">Diff preview truncated.</span>}
  </pre>;
}

type OpenFileHistory = { path: string; entries: FileHistoryEntry[]; start?: string };

function FileHistoryViewer({ repository, history, onClose, onError }: {
  repository: string;
  history: OpenFileHistory;
  onClose: () => void;
  onError: (error: string) => void;
}) {
  const [selected, setSelected] = useState<FileHistoryEntry | undefined>(history.entries[0]);
  const [wholeFile, setWholeFile] = useState(false);
  const id = selected?.commit.id ?? '';
  const loadPatch = useCallback(() => window.titan.fileHistoryDiff(repository, history.path, id, wholeFile, history.start),
    [repository, history.path, id, wholeFile, history.start]);
  const { path, previousPath } = selected?.file ?? { path: history.path };
  const name = previousPath ? `${previousPath} → ${path}` : path;

  return <div className="file-history-workspace">
    <aside className="file-history-sidebar" aria-label="File history">
      <div className="pane-heading"><span className="truncate" title={history.path}>{history.path}</span>
        <span className="file-history-count">{history.entries.length} {history.entries.length === 1 ? 'commit' : 'commits'}</span>
      </div>
      <ul className="search-results" aria-label="File commits">
        {history.entries.map((entry) => <li key={entry.commit.id}>
          <button type="button" aria-pressed={entry === selected} onClick={() => setSelected(entry)} onContextMenu={(event) => {
            event.preventDefault();
            void window.titan.fileHistoryCommitMenu(repository, history.path, entry.commit.id, history.start)
              .catch((reason) => onError(message(reason)));
          }}>
            <strong>{entry.commit.subject || '(no subject)'}</strong>
            <span><code>{entry.commit.id.slice(0, 7)}</code> · {entry.commit.author} · {shortDate.format(new Date(entry.commit.date))}</span>
          </button>
        </li>)}
      </ul>
    </aside>
    <PaneDivider pane="file-history" />
    <section className="file-history-diff" aria-label="File history diff">
      <div className="pane-heading diff-heading">
        <span className="truncate" title={name}>{name}</span>
        {selected && <button type="button" className="refresh-changes diff-toggle" onClick={() => setWholeFile(!wholeFile)}>
          {wholeFile ? 'Show changes only' : 'Show whole file'}
        </button>}
        <button type="button" className="close-icon close-diff" aria-label="Close file history" aria-keyshortcuts="Escape"
          title="Close file history (Esc)" onClick={onClose} />
      </div>
      {selected ? <Patch key={`${id}:${wholeFile}`} load={loadPatch} wholeFile={wholeFile} />
        : <p className="panel-note">No commits found for this file.</p>}
    </section>
  </div>;
}

function FileButton({ file, selected, disabled, depth, onClick, onContextMenu }: {
  file: ChangedFile;
  selected: boolean;
  disabled?: boolean;
  // Set when the file is shown in a tree: only its name is shown, indented to its folder.
  depth?: number;
  onClick: () => void;
  onContextMenu: (event: MouseEvent) => void;
}) {
  const { status, path, previousPath } = file;
  const label = previousPath ? `${previousPath} → ${path}` : path;
  const name = depth === undefined ? label : path.slice(path.lastIndexOf('/') + 1);
  return <button className="file" type="button" title={label} aria-pressed={selected} disabled={disabled} onClick={onClick} onContextMenu={onContextMenu}
    style={depth === undefined ? undefined : { paddingInlineStart: treeIndent(depth) }}>
    <span className={`file-status ${status}`} title={statusLabels[status]}>{status}</span><span className="truncate">{name}</span>
  </button>;
}

type FileView = 'path' | 'tree';

function readFileView(path: string): FileView {
  try {
    if (localStorage.getItem(`git-titan.file-view.${path}`) === 'tree') return 'tree';
  } catch {
    // Use the default when storage is unavailable.
  }
  return 'path';
}

// How changed files are listed in a repository, remembered per repository.
function useFileView(path: string) {
  const [view, setView] = useState(() => readFileView(path));
  useEffect(() => setView(readFileView(path)), [path]);
  const change = useCallback((next: FileView) => {
    setView(next);
    try {
      localStorage.setItem(`git-titan.file-view.${path}`, next);
    } catch {
      // Keep the setting in memory for the current session.
    }
  }, [path]);
  return [view, change] as const;
}

function FileViewToggle({ view, onChange }: { view: FileView; onChange: (view: FileView) => void }) {
  return <div className="file-view-toggle" role="group" aria-label="Show files as">
    {(['path', 'tree'] as const).map((option) => <button key={option} type="button" aria-pressed={view === option}
      title={option === 'path' ? 'Show full file paths' : 'Show files in folders'} onClick={() => onChange(option)}>
      {option === 'path' ? 'Path' : 'Tree'}
    </button>)}
  </div>;
}

function treeIndent(depth: number) {
  return `${13 + depth * 14}px`;
}

type FileFolder<T> = { name: string; path: string; folders: FileFolder<T>[]; files: T[] };

function buildFileTree<T extends { path: string }>(files: readonly T[]) {
  const root: FileFolder<T> = { name: '', path: '', folders: [], files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      const path = folder.path ? `${folder.path}/${part}` : part;
      let child = folder.folders.find((entry) => entry.path === path);
      if (!child) {
        child = { name: part, path, folders: [], files: [] };
        folder.folders.push(child);
      }
      folder = child;
    }
    folder.files.push(file);
  }
  // Join folders that hold only one folder, so deep single paths take one row.
  const compact = (folder: FileFolder<T>): FileFolder<T> => {
    let current = folder;
    while (current.files.length === 0 && current.folders.length === 1 && current !== root) {
      const [only] = current.folders;
      current = { ...only, name: `${current.name}/${only.name}` };
    }
    return { ...current, folders: current.folders.map(compact).sort((a, b) => a.name.localeCompare(b.name)),
      files: [...current.files].sort((a, b) => a.path.localeCompare(b.path)) };
  };
  return compact(root);
}

// Changed files as a flat list of paths, or nested in collapsible folders.
function FileList<T extends { path: string }>({ files, view, renderFile }: {
  files: readonly T[];
  view: FileView;
  renderFile: (file: T, depth?: number) => ReactNode;
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const tree = useMemo(() => view === 'tree' ? buildFileTree(files) : undefined, [files, view]);
  if (!tree) return <>{files.map((file) => renderFile(file))}</>;
  const toggle = (path: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (!next.delete(path)) next.add(path);
    return next;
  });
  const renderFolder = (folder: FileFolder<T>, depth: number): ReactNode => <Fragment key={`folder:${folder.path}`}>
    {folder.folders.map((child) => {
      const open = !collapsed.has(child.path);
      return <Fragment key={`folder:${child.path}`}>
        <button type="button" className="file-folder" aria-expanded={open} title={child.path}
          style={{ paddingInlineStart: treeIndent(depth) }} onClick={() => toggle(child.path)}>
          <span className={`folder-caret${open ? ' open' : ''}`} aria-hidden="true" />
          <FolderIcon open={open} /><span className="truncate">{child.name}</span>
        </button>
        {open && renderFolder(child, depth + 1)}
      </Fragment>;
    })}
    {folder.files.map((file) => renderFile(file, depth))}
  </Fragment>;
  return <div className="file-tree">{renderFolder(tree, 0)}</div>;
}

type ConflictPick = { side: 'current' | 'incoming'; index: number };

function conflictLines(text: string) {
  return text ? text.split(/(?<=\n)/) : [];
}

function withNewline(line: string) {
  return /\n$/.test(line) ? line : `${line}\n`;
}

// The working file with each resolved block replaced by its picked lines, in the order they were picked.
function mergedConflictText(text: string, blocks: ConflictBlock[], resolutions: ReadonlyMap<number, ConflictPick[]>) {
  let result = '';
  let position = 0;
  blocks.forEach((block, index) => {
    result += text.slice(position, block.start);
    const picks = resolutions.get(index);
    result += picks ? picks.map(({ side, index: line }) => withNewline(conflictLines(block[side])[line] ?? '')).join('') : text.slice(block.start, block.end);
    position = block.end;
  });
  return result + text.slice(position);
}

function ConflictResolver({ repo, file, onResolved, onError }: {
  repo: string; file: string; onResolved: () => Promise<void>; onError: (error: string) => void;
}) {
  const [details, setDetails] = useState<ConflictDetails>();
  const [loadingError, setLoadingError] = useState('');
  const [saving, setSaving] = useState(false);
  // How each block of the working file is resolved, by block index. A block without an entry is unresolved.
  const [resolutions, setResolutions] = useState<ReadonlyMap<number, ConflictPick[]>>(new Map());
  // Resolved blocks whose Current and Incoming lines are still shown for picking.
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  // Free text edits; once set, the file is edited as text instead of block by block.
  const [manual, setManual] = useState<string>();
  const original = details?.workingText;
  const markerSize = details?.markerSize ?? 7;
  const scanned = useMemo(() => scanConflictBlocks(original ?? '', markerSize), [original, markerSize]);
  const manualScan = useMemo(() => manual === undefined ? undefined : scanConflictBlocks(manual, markerSize), [manual, markerSize]);
  // Markers the block view cannot pair up can only be fixed as text.
  const blockView = original !== undefined && manual === undefined && !(scanned.hasMarkers && !scanned.blocks.length);

  useEffect(() => {
    let active = true;
    window.titan.conflict(repo, file).then((conflict) => {
      if (!active) return;
      setDetails(conflict);
      setResolutions(new Map());
      setExpanded(new Set());
      setManual(undefined);
    }, (reason) => { if (active) setLoadingError(message(reason)); });
    return () => { active = false; };
  }, [repo, file]);

  async function resolve(resolution: ConflictResolution) {
    if (!details || saving) return;
    setSaving(true);
    try {
      await window.titan.resolveConflict(repo, file, details.version, resolution);
      await onResolved();
    } catch (reason) {
      onError(message(reason));
    } finally {
      setSaving(false);
    }
  }

  function setResolution(index: number, picks: ConflictPick[] | undefined) {
    setResolutions((current) => {
      const next = new Map(current);
      if (picks) next.set(index, picks);
      else next.delete(index);
      return next;
    });
  }

  function setExpandedBlock(index: number, open: boolean) {
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(index);
      else next.delete(index);
      return next;
    });
  }

  function accept(index: number, sides: ConflictPick['side'][]) {
    const block = scanned.blocks[index];
    setResolution(index, sides.flatMap((side) => conflictLines(block[side]).map((_, line) => ({ side, index: line }))));
    setExpandedBlock(index, false);
  }

  function togglePick(index: number, pick: ConflictPick, checked: boolean) {
    const list = (resolutions.get(index) ?? []).filter(({ side, index: line }) => side !== pick.side || line !== pick.index);
    const next = checked ? [...list, pick] : list;
    setResolution(index, next.length ? next : undefined);
    setExpandedBlock(index, true);
  }

  if (loadingError) return <ErrorMessage message={loadingError} />;
  if (!details) return <p className="panel-note" role="status">Loading conflict…</p>;
  const sides = [{ kind: 'current', label: 'Current', side: details.current },
    { kind: 'incoming', label: 'Incoming', side: details.incoming }] as const;

  const { blocks } = scanned;
  const remaining = blocks.length - resolutions.size;
  const text = manual ?? (original !== undefined ? mergedConflictText(original, blocks, resolutions) : undefined);
  const hasMarkers = manualScan ? manualScan.hasMarkers : blockView ? remaining > 0 : scanned.hasMarkers;
  const status = manualScan ? (manualScan.blocks.length ? `${manualScan.blocks.length} conflict ${manualScan.blocks.length === 1 ? 'block' : 'blocks'} remaining`
      : manualScan.hasMarkers ? 'Conflict markers remain in the text. Edit them below.' : 'No conflict markers in the text')
    : blockView ? (remaining ? `${remaining} conflict ${remaining === 1 ? 'block' : 'blocks'} remaining` : 'All conflict blocks resolved')
    : 'Conflict markers could not be matched. Edit them below.';

  const resultLines = (block: ConflictBlock, picks: ConflictPick[]) => picks.length
    ? picks.map(({ side, index }, order) => <span key={order} className={`conflict-result-line ${side}`} title={`From ${side} line ${index + 1}`}>
      {(conflictLines(block[side])[index] ?? '').replace(/\r?\n$/, '')}
    </span>)
    : <span className="conflict-result-line empty">(No lines)</span>;

  const blockSection = (block: ConflictBlock, index: number) => {
    const picks = resolutions.get(index);
    const lines = { current: conflictLines(block.current), incoming: conflictLines(block.incoming) };
    if (picks && !expanded.has(index)) return <section className="conflict-block resolved" aria-label={`Conflict at line ${block.line}`}>
      <header><h3>Conflict at line {block.line} · resolved</h3>
        <span className="conflict-block-actions">
          <button type="button" className="refresh-changes" disabled={saving} onClick={() => setExpandedBlock(index, true)}>Change</button>
          <button type="button" className="refresh-changes" disabled={saving} onClick={() => setResolution(index, undefined)}>Undo</button>
        </span>
      </header>
      <pre className="conflict-result" role="region" aria-label="Accepted lines">{resultLines(block, picks)}</pre>
    </section>;
    const side = (kind: ConflictPick['side'], label: string) => <section className={`conflict-side ${kind}`} aria-label={`${label} change`}>
      <header><h3>{label}</h3><button type="button" className="refresh-changes" disabled={saving}
        onClick={() => accept(index, [kind])}>Accept {kind}</button></header>
      <pre>{lines[kind].length ? lines[kind].map((line, number) => {
        const order = picks?.findIndex((pick) => pick.side === kind && pick.index === number) ?? -1;
        return <span className="conflict-line" key={number} data-selected={order >= 0 ? '' : undefined}>
          <span className="patch-line-select">
            <input type="checkbox" aria-label={`Add ${kind} line ${number + 1}`} checked={order >= 0} disabled={saving}
              onChange={(event) => togglePick(index, { side: kind, index: number }, event.currentTarget.checked)} />
          </span>
          <span className="conflict-pick-order" aria-hidden="true">{order >= 0 ? order + 1 : ''}</span>
          {line.replace(/\r?\n$/, '')}
        </span>;
      }) : '(No lines)'}</pre>
    </section>;
    return <section className="conflict-block" aria-label={`Conflict at line ${block.line}`}>
      <header><h3>Conflict at line {block.line}</h3>
        <span className="conflict-block-actions">
          {picks && <button type="button" className="refresh-changes" disabled={saving} onClick={() => setResolution(index, undefined)}>Clear</button>}
          <button type="button" className="refresh-changes accept-both" disabled={saving}
            onClick={() => accept(index, ['current', 'incoming'])}>Accept both</button>
          {picks && <button type="button" className="refresh-changes accept-both" disabled={saving}
            onClick={() => setExpandedBlock(index, false)}>Done</button>}
        </span>
      </header>
      <div className="conflict-sides">
        {side('current', 'Current')}
        <PaneDivider pane="conflict" />
        {side('incoming', 'Incoming')}
      </div>
      {picks && <pre className="conflict-result" role="region" aria-label="Accepted lines">{resultLines(block, picks)}</pre>}
    </section>;
  };
  // Text between blocks, trimmed of the newline that ends the previous segment so blocks sit flush against it.
  const plain = (value: string, key: string) => value && <pre className="conflict-context" key={key}>{value.replace(/\r?\n$/, '')}</pre>;
  return <div className="conflict-resolver">
    <div className="conflict-toolbar">
      {original !== undefined && <div className={`conflict-status ${hasMarkers ? 'unresolved' : 'resolved'}`} role="status">{status}</div>}
      <div className="conflict-whole-file">
        {sides.map(({ kind, side }) => <button key={kind} type="button" className={`refresh-changes ${kind}`} disabled={saving}
          title={side ? `Resolve the whole file with the ${kind} version` : `Resolve by deleting the file`}
          onClick={() => void resolve({ kind })}>{side ? `Use ${kind} version` : `Accept ${kind} deletion`}</button>)}
      </div>
    </div>
    {original === undefined ? <div className="conflict-sides">
      {sides.map(({ kind, label, side }) => <Fragment key={kind}>
        {kind === 'incoming' && <PaneDivider pane="conflict" />}
        <section className={`conflict-side ${kind}`} aria-label={`${label} version`}>
          <header><h3>{label}</h3></header>
          {side?.text !== undefined ? <pre>{side.text || '(Empty file)'}</pre>
            : <p className="panel-note">{side ? `Preview unavailable · ${side.id.slice(0, 7)}` : 'Deleted on this side.'}</p>}
        </section>
      </Fragment>)}
    </div> : blockView ? <section className="conflict-merged" aria-label="Merged file">
      {blocks.map((block, index) => <Fragment key={block.start}>
        {plain(original.slice(index ? blocks[index - 1].end : 0, block.start), `text-${block.start}`)}
        {blockSection(block, index)}
      </Fragment>)}
      {plain(original.slice(blocks.at(-1)?.end ?? 0), 'text-end')}
      {!original && <p className="panel-note">(Empty file)</p>}
    </section> : <label className="conflict-edit">Resolved file<textarea rows={16} value={text} spellCheck={false} disabled={saving}
      onChange={(event) => setManual(event.target.value)} /></label>}
    {original !== undefined ? <form className="conflict-actions" onSubmit={(event) => {
      event.preventDefault();
      if (!hasMarkers && text !== undefined) void resolve({ kind: 'edit', text, original });
    }}>
      {blockView ? <button type="button" className="refresh-changes" disabled={saving} onClick={() => setManual(text)}>Edit as text</button>
        : manual !== undefined && <button type="button" className="refresh-changes" disabled={saving}
          title="Discard text edits and return to the block view" onClick={() => setManual(undefined)}>Back to blocks</button>}
      <button type="button" className="refresh-changes" disabled={saving}
        title="Stage the file currently on disk" onClick={() => void resolve({ kind: 'working' })}>Stage external edits</button>
      <button type="submit" className="open-button" disabled={saving || hasMarkers}>{saving ? 'Saving…' : 'Save and stage resolution'}</button>
    </form> : <>
      <p className="panel-note">Choose a version above, or resolve the file externally.</p>
      <div className="conflict-actions"><button type="button" className="refresh-changes" disabled={saving}
        title="Stage the file currently on disk" onClick={() => void resolve({ kind: 'working' })}>Stage external edits</button></div>
    </>}
  </div>;
}

function Inspector({ repo, commit, pullSource, fileIndex, onSelectFile, onFileMenu, onCommitMenu, consumeCommitSelection, onSuccess, onError }: {
  repo: Repository;
  commit: Commit;
  pullSource?: PullRequestSource;
  fileIndex?: number;
  onSelectFile: SelectFile;
  onFileMenu: OpenFileMenu;
  onCommitMenu: (event: MouseEvent, id: string) => void;
  consumeCommitSelection: (id: string) => boolean;
  onSuccess: (text: string) => void;
  onError: (error: string) => void;
}) {
  const [details, setDetails] = useState<CommitDetails>();
  const [error, setError] = useState('');
  const [fileView, setFileView] = useFileView(repo.path);
  const indexedFiles = useMemo(() => details?.files.map((file, index) => ({ ...file, index })) ?? [], [details]);
  useEffect(() => {
    let active = true;
    window.titan.details(repo.path, commit.id, consumeCommitSelection(commit.id))
      .then((result) => { if (active) setDetails(result); }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [repo.path, commit.id, consumeCommitSelection]);

  return <aside className="inspector" aria-label="Commit details">
    <div className="pane-heading">Commit details
      <div className="commit-actions">
        <FileViewToggle view={fileView} onChange={setFileView} />
        <button type="button" className="refresh-changes" aria-label="Copy commit SHA" title={`Copy ${commit.id}`}
          onClick={() => void window.titan.copyCommitSha(repo.path, commit.id)
            .then(() => onSuccess('Commit SHA copied.'), (reason) => onError(message(reason)))}>
          <code>{commit.id.slice(0, 7)}</code>
        </button>
        <button type="button" className="refresh-changes" aria-label="Commit actions" aria-haspopup="menu"
          onClick={(event) => onCommitMenu(event, commit.id)}>Actions</button>
      </div>
    </div>
    <div className="commit-info">
      <h2>{commit.subject || '(no subject)'}</h2>
      <p className="commit-author"><Avatar repository={repo.path} name={commit.author} email={commit.email} large />
        <span title={commit.email ? `${commit.author} <${commit.email}>` : commit.author}>{commit.author}</span>
        <span>·</span> <time dateTime={commit.date}>{longDate.format(new Date(commit.date))}</time></p>
      {commit.squashSource ? <p>Squashed from <strong>{commit.squashSource}</strong></p>
        : pullSource && <p>PR #{pullSource.number} from <strong>{pullSource.branch}</strong></p>}
      {details?.message.includes('\n') && <div className="commit-body">{details.message.slice(details.message.indexOf('\n') + 1).trimStart()}</div>}
    </div>
    <div className="files-heading">Changed files {details && <span>{details.files.length}</span>}</div>
    {commit.parents.length > 1 && <p className="merge-note">Compared with first parent <code>{commit.parents[0].slice(0, 7)}</code></p>}
    <ErrorMessage message={error} />
    {!details && !error && <p className="panel-note">Loading commit…</p>}
    {details?.files.length === 0 && <p className="panel-note">No changed files.</p>}
    {details && details.files.length > 0 && <div className="files">
      <FileList files={indexedFiles} view={fileView} renderFile={(file, depth) => <FileButton key={file.path} file={file} depth={depth}
        selected={fileIndex === file.index} onContextMenu={(event) => onFileMenu(event, file.path, commit.id)}
        onClick={() => onSelectFile({ commitId: commit.id, index: file.index, path: file.path })} />} />
    </div>}
  </aside>;
}

function StashInspector({ path, stash, selectedFile, onSelectFile, onFileMenu }: {
  path: string;
  stash: StashEntry;
  selectedFile?: StashFileSelection;
  onSelectFile: SelectFile;
  onFileMenu: OpenFileMenu;
}) {
  const [details, setDetails] = useState<StashDetails>();
  const [error, setError] = useState('');
  const [fileView, setFileView] = useFileView(path);

  useEffect(() => {
    let active = true;
    window.titan.stashDetails(path, stash.id).then((value) => {
      if (active) { setDetails(value); setError(''); }
    }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [path, stash.id]);

  return <aside className="inspector" aria-label="Stash details">
    <div className="pane-heading">Stash details <div className="commit-actions">
      <FileViewToggle view={fileView} onChange={setFileView} /><code title={stash.id}>{stash.selector}</code>
    </div></div>
    <div className="commit-info"><h2>{stash.summary || stash.selector}</h2></div>
    <ErrorMessage message={error} />
    {!details && !error && <p className="panel-note" role="status">Loading stash…</p>}
    {details && <div className="files">
      {stashGroups.every(({ group }) => details[group].length === 0) && <p className="panel-note">No changed files.</p>}
      {stashGroups.map(({ group, label }) => details[group].length > 0 && <section key={group} aria-label={`${label} files`}>
        <div className="files-heading">{label} files <span>{details[group].length}</span></div>
        <div className="file-group-content">
          <FileList files={details[group].map((file, index) => ({ ...file, index }))} view={fileView}
            renderFile={(file, depth) => <FileButton key={file.path} file={file} depth={depth}
              selected={selectedFile?.stashGroup === group && selectedFile.index === file.index}
              onContextMenu={(event) => onFileMenu(event, file.previousPath ?? file.path, undefined, undefined, file.path)}
              onClick={() => onSelectFile({ stashId: stash.id, stashGroup: group, index: file.index, path: file.path })} />} />
        </div>
      </section>)}
    </div>}
  </aside>;
}

function LocalInspector({ path, changes, error, refreshChanges, selectedFile, onSelectFile, onFileMenu, onDiscardFile, onDiscardAll, onReplaceDiff, onRefresh, onCommit, onSuccess, onError }: {
  path: string;
  changes?: LocalChanges;
  error: string;
  refreshChanges: (force?: boolean, manual?: boolean) => Promise<LocalChanges | undefined>;
  selectedFile?: FileSelection;
  onSelectFile: SelectFile;
  onFileMenu: OpenFileMenu;
  onDiscardFile?: (group: ChangeGroup, path: string) => void;
  onDiscardAll?: (group: ChangeGroup) => void;
  onReplaceDiff: (previous: FileSelection, next: FileSelection | undefined) => void;
  onRefresh: () => void;
  onCommit: (repo: Repository) => void;
  onSuccess: (text: string) => void;
  onError: (error: string) => void;
}) {
  const [operation, setOperation] = useState<'stage' | 'unstage' | 'commit' | 'generate'>();
  const [actionError, setActionError] = useState('');
  const [fileView, setFileView] = useFileView(path);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [agent, setAgent] = useState(readCommitAgent);
  const groups = [{ group: 'staged', label: 'Staged files' }, { group: 'unstaged', label: 'Unstaged files' }] as const;
  const conflicts = changes?.unstaged.filter(({ status }) => status === 'U') ?? [];
  const hasConflicts = conflicts.length > 0;
  const canGenerate = Boolean(changes?.staged.length && !changes.commitOperation && !hasConflicts && !operation);
  const canCommit = Boolean((changes?.staged.length || changes?.mergeHead) && !changes.commitOperation && !hasConflicts && !operation && title.trim());

  async function run(kind: NonNullable<typeof operation>, action: () => Promise<void>, afterUpdate?: (updated: LocalChanges) => void) {
    setOperation(kind);
    setActionError('');
    let succeeded = false;
    try {
      await action();
      succeeded = true;
    } catch (reason) {
      if (kind === 'generate') onError(message(reason));
      else setActionError(message(reason));
    }
    try {
      const updated = await refreshChanges(true);
      if (updated && succeeded) afterUpdate?.(updated);
    } finally {
      setOperation(undefined);
    }
  }

  function changeStaging(group: ChangeGroup, filePath?: string) {
    const bulkAction = group === 'staged' ? window.titan.unstageAll : window.titan.stageAll;
    const action = filePath === undefined ? () => bulkAction(path) : () => window.titan.setStaged(path, group, filePath);
    void run(group === 'staged' ? 'unstage' : 'stage', action, (updated) => {
      if (!selectedFile || !('group' in selectedFile)) return;
      const affectsDiff = filePath === undefined
        ? changes?.[group].some((file) => file.path === selectedFile.path || file.previousPath === selectedFile.path)
        : selectedFile.path === filePath;
      if (!affectsDiff) return;

      if (updated[selectedFile.group].some((file) => file.path === selectedFile.path)) {
        onReplaceDiff(selectedFile, { ...selectedFile });
      } else if (group === 'unstaged' && selectedFile.group === 'unstaged') {
        const previous = changes?.unstaged ?? [];
        const index = previous.findIndex((file) => file.path === selectedFile.path);
        const remaining = new Set(updated.unstaged.map((file) => file.path));
        const next = [...previous.slice(index + 1), ...previous.slice(0, Math.max(0, index))]
          .find((file) => remaining.has(file.path)) ?? updated.unstaged[0];
        onReplaceDiff(selectedFile, next ? { group: 'unstaged', path: next.path } : undefined);
      } else {
        onReplaceDiff(selectedFile, undefined);
      }
    });
  }

  function commit() {
    if (!canCommit) return;
    onRefresh();
    void run('commit', async () => {
      const commitMessage = description.trim() ? `${title.trim()}\n\n${description}` : title.trim();
      const result = await window.titan.commit(path, commitMessage);
      setTitle('');
      setDescription('');
      if ('repo' in result) {
        onCommit(result.repo);
        onSuccess(`Committed ${result.repo.head.slice(0, 7)}.`);
      } else {
        setActionError(`Commit created. Reopen the repository to reload its history.\n${result.refreshError}`);
      }
    });
  }

  function generate() {
    if (!canGenerate) return;
    void run('generate', async () => {
      const draft = await window.titan.generateCommitMessage(path, agent);
      setTitle(draft.title);
      setDescription(draft.description);
    });
  }

  return <aside className="inspector local-inspector" aria-label="Local changes">
    <div className="pane-heading">Local Changes <div className="commit-actions">
      <FileViewToggle view={fileView} onChange={setFileView} />
      <button className="refresh-changes" type="button" disabled={Boolean(operation)}
        onClick={() => { onRefresh(); void refreshChanges(true, true); }}>Refresh</button>
    </div></div>
    <ErrorMessage message={error} />
    {!changes && !error && <p className="panel-note" role="status">Loading local changes…</p>}
    {changes && <div className="files">
      {hasConflicts && <section aria-label="Conflicted files">
        <div className="files-heading conflict-heading">Conflicted files <span>{conflicts.length}</span></div>
        <div className="file-group-content">
          <FileList files={conflicts} view={fileView} renderFile={(file, depth) => <div className="local-file-row conflict-file" key={file.path}>
            <FileButton file={file} depth={depth} selected={Boolean(selectedFile && 'group' in selectedFile && selectedFile.group === 'unstaged' && selectedFile.path === file.path)}
              onContextMenu={(event) => onFileMenu(event, file.path)}
              onClick={() => onSelectFile({ group: 'unstaged', path: file.path })} />
            <button type="button" className="staging-button" aria-label={`Resolve ${file.path}`}
              onClick={() => onSelectFile({ group: 'unstaged', path: file.path })}>Resolve</button>
          </div>} />
        </div>
      </section>}
      {groups.map(({ group, label }) => {
        const files = changes[group].filter(({ status }) => status !== 'U');
        const stagingAction = group === 'staged' ? 'unstage' : 'stage';
        const actionLabel = group === 'staged' ? 'Unstage' : 'Stage';
        return <section key={group} aria-label={label}>
          <div className="files-heading">{label} <span className="file-group-actions">
            {files.length}
            <button type="button" className="staging-button" data-staging-action={stagingAction}
              disabled={Boolean(operation) || files.length === 0 || (group === 'unstaged' && hasConflicts)}
              onClick={() => changeStaging(group)}>{actionLabel} All</button>
            <button type="button" className="staging-button danger-button" aria-label={`Discard all ${group} changes`}
              disabled={Boolean(operation) || files.length === 0 || hasConflicts || !onDiscardAll}
              onClick={() => onDiscardAll?.(group)}>Discard All</button>
          </span></div>
          <ResizableList pane={group}>
            {files.length === 0 && <p className="panel-note">No {group} changes.</p>}
            <FileList files={files} view={fileView} renderFile={(file, depth) => <div className="local-file-row" key={file.path}>
                <FileButton file={file} depth={depth} disabled={Boolean(operation)}
                  onContextMenu={(event) => onFileMenu(event, file.previousPath ?? file.path, undefined, { group, path: file.path })}
                  selected={Boolean(selectedFile && 'group' in selectedFile && selectedFile.group === group && selectedFile.path === file.path)}
                  onClick={() => onSelectFile({ group, path: file.path })} />
                <button type="button" className="staging-button" data-staging-action={stagingAction}
                  aria-label={`${actionLabel} ${file.path}`} disabled={Boolean(operation)} onClick={() => changeStaging(group, file.path)}>{actionLabel}</button>
                <button type="button" className="staging-button danger-button" aria-label={`Discard ${group} changes to ${file.path}`}
                  disabled={Boolean(operation) || !onDiscardFile} onClick={() => onDiscardFile?.(group, file.path)}>Discard</button>
              </div>} />
          </ResizableList>
        </section>;
      })}
    </div>}
    {changes && <PaneDivider pane="commit" />}
    {changes?.commitOperation ? <div className="commit-form">
      <p className="commit-feedback">{commitOperationLabels[changes.commitOperation.operation]} in progress. {hasConflicts
        ? 'Resolve the conflicted files before continuing.'
        : `Use Continue ${changes.commitOperation.operation} in the toolbar when the resolution is staged.`}</p>
      <ErrorMessage className="commit-feedback error" message={actionError} onDismiss={() => setActionError('')} />
    </div> : <form className="commit-form" onSubmit={(event) => { event.preventDefault(); commit(); }}>
      <div className="commit-agent-controls">
        <select aria-label="Commit message agent" value={agent} disabled={Boolean(operation)} onChange={(event) => {
          const next = event.target.value as CommitAgent;
          setAgent(next);
          saveCommitAgent(next);
        }}>
          <option value="codex">Codex</option>
          <option value="claude">Claude Code</option>
          <option value="copilot">GitHub Copilot</option>
        </select>
        <button className="refresh-changes" type="button" disabled={!canGenerate} onClick={generate}>{operation === 'generate' ? 'Generating…' : 'Generate message'}</button>
      </div>
      <p className="commit-agent-note">Sends the staged diff to the selected agent.</p>
      <label>Commit title<input type="text" required value={title} disabled={operation === 'commit' || operation === 'generate'} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Description (optional)<textarea rows={3} value={description} disabled={operation === 'commit' || operation === 'generate'} onChange={(event) => setDescription(event.target.value)} /></label>
      {hasConflicts && <p className="commit-feedback">Resolve the conflicted files before committing.</p>}
      {changes?.squashSource && <p className="commit-feedback">Squashing from <strong>{changes.squashSource}</strong>.</p>}
      {(changes?.mergeHead || changes?.squashSource) && !hasConflicts && <p className="commit-feedback">Ready to commit the merge.</p>}
      <ErrorMessage className="commit-feedback error" message={actionError} onDismiss={() => setActionError('')} />
      <button className="commit-button" type="submit" disabled={!canCommit}>{operation === 'commit' ? 'Committing…'
        : changes?.squashSource ? 'Commit squash' : changes?.mergeHead ? 'Commit merge' : 'Commit'}</button>
    </form>}
  </aside>;
}

function CommitOperationDialog({ commit, branch, head, operation, onConfirm, onDismiss }: {
  commit: Commit; branch: string; head: string; operation: CommitOperation; onConfirm: (action: CommitOperationAction) => void; onDismiss: () => void;
}) {
  const [mainline, setMainline] = useState(1);
  const merge = commit.parents.length > 1;
  const label = commitOperationLabels[operation];
  return <Popup heading={`${label} commit?`} onDismiss={onDismiss} actions={<>
    <button className="open-button secondary" type="button" autoFocus onClick={onDismiss}>Cancel</button>
    <button className="open-button" type="button" onClick={() => onConfirm({
      kind: 'start', id: commit.id, branch, head, operation, mainline: merge ? mainline : undefined,
    })}>{label}</button>
  </>}>
    {label} <strong>{commit.subject || '(no subject)'}</strong> (<code>{commit.id.slice(0, 7)}</code>) on{' '}
    <strong>{branch || `detached HEAD at ${head.slice(0, 7)}`}</strong>?
    {merge && <label className="commit-mainline">Mainline parent
      <select value={mainline} onChange={(event) => setMainline(Number(event.target.value))}>
        {commit.parents.map((id, index) => <option key={index} value={index + 1}>Parent {index + 1} · {id.slice(0, 7)}</option>)}
      </select>
    </label>}
  </Popup>;
}

function EditMessageDialog({ heading, label, initial, multiline, note, onSave, onDismiss }: {
  heading: string; label: string; initial: string; multiline?: boolean; note?: ReactNode; onSave: (text: string) => void; onDismiss: () => void;
}) {
  const [text, setText] = useState(initial);
  const form = useId();
  const unchanged = !text.trim() || text.trim() === initial.trim();
  return <Popup heading={heading} onDismiss={onDismiss} actions={<>
    <button className="open-button secondary" type="button" onClick={onDismiss}>Cancel</button>
    <button className="open-button" type="submit" form={form} disabled={unchanged}>Save</button>
  </>}>
    <form id={form} className="message-edit" onSubmit={(event) => {
      event.preventDefault();
      if (!unchanged) onSave(text);
    }}>
      <label>{label}
        {multiline
          ? <textarea value={text} rows={8} autoFocus onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit(); }} />
          : <input type="text" value={text} autoFocus onFocus={(event) => event.currentTarget.select()} onChange={(event) => setText(event.target.value)} />}
      </label>
      {note && <p className="panel-note">{note}</p>}
    </form>
  </Popup>;
}

function CreateTagDialog({ commit, onCreate, onDismiss }: {
  commit: Commit; onCreate: (name: string, message?: string) => void; onDismiss: () => void;
}) {
  const [name, setName] = useState('');
  const [tagMessage, setTagMessage] = useState('');
  const form = useId();
  return <Popup heading="Create tag" onDismiss={onDismiss} actions={<>
    <button className="open-button secondary" type="button" onClick={onDismiss}>Cancel</button>
    <button className="open-button" type="submit" form={form} disabled={!name.trim()}>Create tag</button>
  </>}>
    <form id={form} className="message-edit" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim()) onCreate(name.trim(), tagMessage.trim() ? tagMessage : undefined);
    }}>
      <p className="panel-note">On <strong>{commit.subject || '(no subject)'}</strong> (<code>{commit.id.slice(0, 7)}</code>)</p>
      <label>Tag name<input type="text" value={name} autoFocus spellCheck={false} placeholder="v1.0.0"
        onChange={(event) => setName(event.target.value)} /></label>
      <label>Message (optional)<textarea value={tagMessage} rows={4} onChange={(event) => setTagMessage(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit(); }} /></label>
      <p className="panel-note">{tagMessage.trim() ? 'Creates an annotated tag with this message.' : 'Without a message, creates a lightweight tag.'}</p>
    </form>
  </Popup>;
}

function RepositoryWorkspace({ repo, syncing, searchMode, onSearchModeChange, onCloseSearch, onPull, onPush, onRepositoryUpdate, onSuccess }: {
  repo: Repository;
  syncing?: RemoteAction;
  searchMode: SearchMode | null;
  onSearchModeChange: (mode: SearchMode) => void;
  onCloseSearch: () => void;
  onPull: () => Promise<Repository | undefined>;
  onPush: () => void;
  onRepositoryUpdate: (repo: Repository) => void;
  onSuccess: (path: string, text: string) => void;
}) {
  const [selected, setSelected] = useState<HistorySelection>(null);
  const [selectedBranch, setSelectedBranch] = useState<Ref>();
  const [solo, setSolo] = useState<SoloTarget>();
  const [soloHistory, setSoloHistory] = useState<SoloHistory & { target: SoloTarget }>();
  const [searchCommit, setSearchCommit] = useState<Commit>();
  const [fileHistory, setFileHistory] = useState<OpenFileHistory>();
  const pendingCommitSelection = useRef<string | null>(null);
  const [pulledHead, setPulledHead] = useState<string>();
  const [file, setFile] = useState<FileSelection>();
  const [stashes, setStashes] = useState<StashEntry[]>();
  const [stashBusy, setStashBusy] = useState(false);
  const [stashToRemove, setStashToRemove] = useState<StashEntry>();
  const [fileToDiscard, setFileToDiscard] = useState<DiscardFileTarget>();
  const [allToDiscard, setAllToDiscard] = useState<DiscardAllTarget>();
  const [hunkToDiscard, setHunkToDiscard] = useState<DiscardHunkTarget>();
  const discardHunkLabel = hunkToDiscard?.lineOffsets ? 'Discard Selected Lines' : 'Discard Hunk';
  const [discardingFile, setDiscardingFile] = useState(false);
  const [changes, setChanges] = useState<LocalChanges>();
  const [lineStats, setLineStats] = useState<LocalLineStats>();
  const [changesError, setChangesError] = useState('');
  const [sidebarError, setSidebarError] = useState('');
  const [actionForm, setActionForm] = useState<RepositoryForm>();
  const [pendingAbort, setPendingAbort] = useState<PendingAbort>();
  const [commitToApply, setCommitToApply] = useState<{ commit: Commit; operation: CommitOperation; branch: string; head: string }>();
  const [commitToAbort, setCommitToAbort] = useState<PendingCommitOperation>();
  const [commitToTag, setCommitToTag] = useState<Commit>();
  const [commitToEdit, setCommitToEdit] = useState<{ commit: Commit; message: string; branch: string; head: string }>();
  const [commitToReset, setCommitToReset] = useState<{ commit: Commit; branch: string; head: string; mode: ResetMode }>();
  const [stashToRename, setStashToRename] = useState<StashEntry>();
  const [applyingCommit, setApplyingCommit] = useState(false);
  const [pullSources, setPullSources] = useState<ReadonlyMap<string, PullRequestSource>>(() => new Map());
  const [loadingSources, setLoadingSources] = useState(false);
  const attemptedSourceLookup = useRef(false);
  const [aborting, setAborting] = useState(false);
  const showSuccess = useCallback((text: string) => onSuccess(repo.path, text), [onSuccess, repo.path]);
  const workspace = useRef<HTMLDivElement>(null);
  const statusRequest = useRef<Promise<LocalChanges | undefined> | undefined>(undefined);
  const lineStatsRequest = useRef<Promise<LocalLineStats | undefined> | undefined>(undefined);
  const soloId = solo && repo.refs.find((ref) => ref.kind === solo.kind && ref.name === solo.name)?.id;
  const soloView = solo && soloHistory?.target === solo ? soloHistory : undefined;
  const findCommit = (id: unknown) => repo.commits.find((entry) => entry.id === id) ?? soloView?.commits.find((entry) => entry.id === id)
    ?? (searchCommit?.id === id ? searchCommit : undefined);
  const commit = findCommit(selected);
  const stash = selected && typeof selected === 'object' ? selected : undefined;
  const destination = repo.upstream ? `${repo.upstream.remote}/${repo.upstream.ref.slice('refs/heads/'.length)}` : undefined;
  const diffKind = file && ('stashId' in file ? `${file.stashId}:${file.stashGroup}` : 'group' in file ? file.group : file.commitId);
  const conflicts = changes?.unstaged.filter(({ status }) => status === 'U') ?? [];
  const mergeToAbort = changes?.mergeHead ? { expected: changes.mergeHead, squash: false }
    : changes?.squashSource ? { expected: changes.squashSource, squash: true } : undefined;
  const pendingCommitOperation = changes?.commitOperation;
  const localFiles = useMemo(() => changes ? new Set([...changes.staged, ...changes.unstaged].map(({ path }) => path)).size : 0, [changes]);
  const historyRepo = useMemo(() => solo ? { ...repo, commits: soloView?.commits ?? [], hasOlderCommits: soloView?.hasOlderCommits ?? false } : repo, [repo, solo, soloView]);
  // A soloed history keeps only the stashes made on that branch's commits.
  const historyStashes = useMemo(() => {
    if (!solo || !stashes) return stashes;
    const ids = new Set(soloView?.commits.map(({ id }) => id));
    return stashes.filter(({ base }) => ids.has(base));
  }, [solo, soloView, stashes]);
  const isConflict = Boolean(file && 'group' in file && file.group === 'unstaged' && conflicts.some((conflict) => conflict.path === file.path));
  const editableDiff = file && 'group' in file && !isConflict && !discardingFile ? file : undefined;
  const canDiscardHunk = editableDiff && changes?.[editableDiff.group].some(({ path, status }) => path === editableDiff.path && status === 'M');

  const refreshChanges = useCallback((force = false, manual = false) => {
    if (!force && statusRequest.current) return statusRequest.current;
    const request: Promise<LocalChanges | undefined> = window.titan.changes(repo.path, manual).then((value) => {
      if (statusRequest.current === request) {
        setChanges(value);
        setChangesError('');
        // Explicit staging and conflict actions manage their own diff selection.
        if (!force) setFile((current) => current && 'group' in current &&
          !value[current.group].some(({ path }) => path === current.path) &&
          !value[current.group === 'staged' ? 'unstaged' : 'staged'].some(({ path }) => path === current.path)
          ? undefined : current);
      }
      return value;
    }, (reason) => {
      if (statusRequest.current === request) setChangesError(message(reason));
      return undefined;
    }).finally(() => {
      if (statusRequest.current === request) statusRequest.current = undefined;
    });
    statusRequest.current = request;
    return request;
  }, [repo.path]);

  useEffect(() => {
    void refreshChanges(true);
  }, [repo.branch, repo.head, refreshChanges]);

  useEffect(() => {
    if (!localFiles) {
      setLineStats(undefined);
      return;
    }
    let active = true;
    if (!lineStatsRequest.current) {
      lineStatsRequest.current = window.titan.localLineStats(repo.path).catch(() => undefined).finally(() => {
        lineStatsRequest.current = undefined;
      });
    }
    lineStatsRequest.current.then((stats) => { if (active) setLineStats(stats); });
    return () => { active = false; };
  }, [changes, localFiles, repo.path]);

  const stashListChanged = useCallback((entries: StashEntry[], removed?: Pick<StashEntry, 'id' | 'selector'>) => {
    setStashes((current) => current?.length === entries.length &&
      entries.every((entry, index) => sameStash(current[index], entry) && current[index].summary === entry.summary) ? current : entries);
    setSelected((current) => {
      if (!current || typeof current === 'string') return current;
      if (removed && current.id === removed.id && current.selector === removed.selector) return null;
      const match = entries.find((entry) => sameStash(current, entry)) ?? entries.find(({ id }) => id === current.id);
      return match && sameStash(current, match) && current.summary === match.summary ? current : match ?? null;
    });
    setFile((current) => current && 'stashId' in current &&
      (current.stashId === removed?.id || !entries.some(({ id }) => id === current.stashId)) ? undefined : current);
  }, []);

  const externalRepositoryChanged = useEffectEvent((next: Repository) => {
    if (typeof selected === 'string' && (selected === repo.head || (searchCommit?.id !== selected && !next.commits.some(({ id }) => id === selected)))) {
      pendingCommitSelection.current = null;
      const nextSelection = next.head || next.commits[0]?.id || '';
      if (nextSelection !== selected) setSelectedBranch(undefined);
      setSelected(nextSelection);
      if (selected !== next.head) setFile(undefined);
    }
    if (repo.branch !== next.branch || repo.head !== next.head) {
      setFile((current) => current && 'group' in current ? undefined : current);
    }
  });

  useEffect(() => {
    let active = true;
    let checking = false;
    async function checkRepository() {
      if (document.hidden) return;
      void refreshChanges();
      if (checking) return;
      checking = true;
      try {
        const update = await window.titan.refresh(repo.path);
        if (!update) return;
        if (update.repo) {
          externalRepositoryChanged(update.repo);
          onRepositoryUpdate(update.repo);
        }
        if (active) stashListChanged(update.stashes);
      } catch {
        // Git can be temporarily busy during an external operation. Retry on the next check.
      } finally {
        checking = false;
      }
    }
    void checkRepository();
    const timer = window.setInterval(checkRepository, repositoryRefreshInterval);
    window.addEventListener('focus', checkRepository);
    document.addEventListener('visibilitychange', checkRepository);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkRepository);
      document.removeEventListener('visibilitychange', checkRepository);
    };
  }, [repo.path, onRepositoryUpdate, refreshChanges, stashListChanged]);

  useEffect(() => window.titan.onRemoveStash((path, selector, id) => {
    if (path !== repo.path || stashBusy || syncing) return;
    const entry = stashes?.find((stash) => stash.id === id && stash.selector === selector);
    if (entry) setStashToRemove(entry);
  }), [repo.path, stashBusy, stashes, syncing]);

  useEffect(() => window.titan.onRenameStash((path, selector, id) => {
    if (path !== repo.path || stashBusy || syncing) return;
    const entry = stashes?.find((stash) => stash.id === id && stash.selector === selector);
    if (entry) setStashToRename(entry);
  }), [repo.path, stashBusy, stashes, syncing]);

  useEffect(() => window.titan.onCreateTag((path, id) => {
    if (path !== repo.path || applyingCommit || syncing) return;
    const target = findCommit(id);
    if (target) setCommitToTag(target);
  }), [repo, searchCommit, soloView, applyingCommit, syncing]);

  useEffect(() => {
    let active = true;
    const unsubscribe = window.titan.onEditCommitMessage((path, id) => {
      if (path !== repo.path || applyingCommit || syncing) return;
      const target = findCommit(id);
      if (!target) return;
      const { branch, head } = repo;
      window.titan.details(repo.path, id).then(({ message }) => {
        if (active) setCommitToEdit({ commit: target, message, branch, head });
      }, (reason) => { if (active) setSidebarError(message(reason)); });
    });
    return () => { active = false; unsubscribe(); };
  }, [repo, searchCommit, soloView, applyingCommit, syncing]);

  useEffect(() => window.titan.onResetToCommit((path, id, mode) => {
    if (path !== repo.path || applyingCommit || syncing) return;
    const commit = findCommit(id);
    if (!commit) return;
    const target = { commit, branch: repo.branch, head: repo.head, mode };
    // Only a hard reset discards work, so only it asks first.
    if (mode === 'hard') setCommitToReset(target);
    else void resetToCommit(target);
  }), [repo, searchCommit, soloView, applyingCommit, syncing]);

  useEffect(() => window.titan.onCommitOperation((path, id, operation) => {
    if (path !== repo.path || applyingCommit || syncing) return;
    const target = findCommit(id);
    if (target) setCommitToApply({ commit: target, operation, branch: repo.branch, head: repo.head });
  }), [repo, searchCommit, soloView, applyingCommit, syncing]);

  useEffect(() => window.titan.onSolo((path, target) => {
    if (path === repo.path) setSolo(target);
  }), [repo.path]);

  useEffect(() => {
    if (!solo) {
      setSoloHistory(undefined);
      return;
    }
    if (!soloId) {
      // The soloed branch was deleted or renamed.
      setSolo(undefined);
      showSuccess(`${solo.name} no longer exists. Showing all branches.`);
      return;
    }
    let active = true;
    window.titan.soloHistory(repo.path, solo.name, solo.kind).then((history) => {
      if (active) setSoloHistory({ ...history, target: solo });
    }, (reason) => {
      if (!active) return;
      setSolo(undefined);
      setSidebarError(message(reason));
    });
    return () => { active = false; };
  }, [repo.path, solo, soloId, showSuccess]);

  useEffect(() => {
    let request = 0;
    const unsubscribe = window.titan.onFileHistory((repository, path, start) => {
      if (repository !== repo.path) return;
      const token = ++request;
      window.titan.fileHistory(repository, path, start).then((entries) => {
        if (token === request) setFileHistory({ path, entries, start });
      }, (reason) => {
        if (token === request) setSidebarError(message(reason));
      });
    });
    return () => { request++; unsubscribe(); };
  }, [repo.path]);

  const requestDiscardFile = useCallback(async (group: ChangeGroup, path: string) => {
    if (discardingFile) return;
    try {
      setFileToDiscard(await window.titan.prepareDiscardFile(repo.path, group, path));
    } catch (reason) {
      setSidebarError(message(reason));
    }
  }, [repo.path, discardingFile]);

  async function requestDiscardAll(group: ChangeGroup) {
    if (discardingFile) return;
    try {
      setAllToDiscard(await window.titan.prepareDiscardAll(repo.path, group));
    } catch (reason) {
      setSidebarError(message(reason));
    }
  }

  useEffect(() => window.titan.onDiscardFile((repository, group, path) => {
    if (repository === repo.path) void requestDiscardFile(group, path);
  }), [repo.path, requestDiscardFile]);

  function clearFile() {
    setFile(undefined);
  }

  function selectCommit(id: string | null, branch?: Ref) {
    clearFile();
    if (id !== selected) pendingCommitSelection.current = id;
    setSelectedBranch(branch);
    setSelected(id);
  }

  const consumeCommitSelection = useCallback((id: string) => {
    if (pendingCommitSelection.current !== id) return false;
    pendingCommitSelection.current = null;
    return true;
  }, []);

  function selectRef(id: string, branch?: Ref) {
    selectCommit(id, branch);
    workspace.current?.querySelector(`[data-commit-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  async function pull() {
    const next = await onPull();
    if (next && next.head !== repo.head) setPulledHead(next.head);
  }

  const revealPulledHead = useEffectEvent((head: string) => {
    // Leave local changes and stashes open.
    if (typeof selected !== 'string') return;
    selectRef(head, selectedBranch && repo.refs.find((ref) => ref.id === head && ref.kind === selectedBranch.kind && ref.name === selectedBranch.name));
  });

  // Runs after the pulled commits have rendered, so the new row can be scrolled into view.
  useEffect(() => {
    if (!pulledHead) return;
    revealPulledHead(pulledHead);
    setPulledHead(undefined);
  }, [pulledHead]);

  function selectSearchResult(result: Commit) {
    setFileHistory(undefined);
    setSearchCommit(result);
    selectRef(result.id);
    onCloseSearch();
  }

  function openFileHistory(path: string, entries: FileHistoryEntry[]) {
    setFileHistory({ path, entries });
    onCloseSearch();
  }

  function openFileMenu(event: MouseEvent, path: string, start?: string, local?: { group: ChangeGroup; path: string }, current?: string) {
    event.preventDefault();
    void window.titan.fileMenu(repo.path, path, start, local, current).catch((reason) => setSidebarError(message(reason)));
  }

  function openCommitMenu(event: MouseEvent, id: string, branch?: string) {
    event.preventDefault();
    if (applyingCommit || syncing) return;
    void window.titan.commitMenu(repo.path, id, branch).catch((reason) => setSidebarError(message(reason)));
  }

  function selectStash(entry: StashEntry) {
    clearFile();
    pendingCommitSelection.current = null;
    setSelectedBranch(undefined);
    setSelected(entry);
    workspace.current?.querySelector(`[data-stash-selector="${CSS.escape(entry.selector)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function closeDiff() {
    workspace.current?.querySelector<HTMLButtonElement>('button.file[aria-pressed="true"]')?.focus();
    clearFile();
  }

  async function discardLocalFile(target: DiscardFileTarget) {
    setFileToDiscard(undefined);
    setDiscardingFile(true);
    try {
      await window.titan.discardFile(repo.path, target);
      setFile((current) => current && 'group' in current &&
        (current.path === target.file.path || current.path === target.file.previousPath) &&
        (target.group === 'staged' || current.group === 'unstaged') ? undefined : current);
      showSuccess(`Discarded changes to ${target.file.path}.`);
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      await refreshChanges(true);
      setDiscardingFile(false);
    }
  }

  async function discardAllLocal(target: DiscardAllTarget) {
    setAllToDiscard(undefined);
    setDiscardingFile(true);
    try {
      await window.titan.discardAll(repo.path, target);
      const paths = new Set(target.files.flatMap(({ path, previousPath }) => previousPath ? [path, previousPath] : [path]));
      setFile((current) => current && 'group' in current && paths.has(current.path) &&
        (target.group === 'staged' || current.group === 'unstaged') ? undefined : current);
      const count = target.files.length;
      showSuccess(`Discarded ${target.group} changes to ${count} ${count === 1 ? 'file' : 'files'}.`);
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      await refreshChanges(true);
      setDiscardingFile(false);
    }
  }

  async function changeLocalHunk(target: DiscardHunkTarget, stage = false) {
    setHunkToDiscard(undefined);
    setDiscardingFile(true);
    try {
      if (stage) {
        await window.titan.stageHunk(repo.path, target);
        const verb = target.group === 'staged' ? 'Unstaged' : 'Staged';
        showSuccess(target.lineOffsets ? `${verb} selected lines in ${target.path}.` : `${verb} hunk in ${target.path}.`);
      } else {
        await window.titan.discardHunk(repo.path, target);
        showSuccess(target.lineOffsets ? `Discarded selected lines in ${target.path}.` : `Discarded hunk in ${target.path}.`);
      }
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      const updated = await refreshChanges(true);
      setFile((current) => {
        if (!current || !('group' in current) || current.group !== target.group || current.path !== target.path) return current;
        return updated && !updated[target.group].some(({ path }) => path === target.path) ? undefined : { ...current };
      });
      setDiscardingFile(false);
    }
  }

  function closeFileHistory() {
    setFileHistory(undefined);
  }

  const closeFileViewOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing) return;
    if ((!fileHistory && !file) || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (fileHistory) closeFileHistory();
    else closeDiff();
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => closeFileViewOnEscape(event);
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  function replaceDiff(previous: FileSelection, next: FileSelection | undefined) {
    setFile((open) => open === previous ? next : open);
  }

  function branchChanged(next: Repository, switched: boolean) {
    onRepositoryUpdate(next);
    if (switched || (typeof selected === 'string' && selected && !next.commits.some(({ id }) => id === selected))) selectRef(next.head);
  }

  async function mergeChanged(next: Repository | undefined, failed: boolean) {
    if (next) branchChanged(next, !failed || next.branch !== repo.branch || next.head !== repo.head);
    const updated = await refreshChanges(true);
    const conflict = updated?.unstaged.find(({ status }) => status === 'U');
    if (conflict || updated?.mergeHead || updated?.squashSource) selectCommit(null);
    // Go straight to the first conflicted file instead of reporting the conflicts.
    if (conflict) setFile({ group: 'unstaged', path: conflict.path });
    return Boolean(conflict);
  }

  const loadPullRequestSources = useCallback(async (manual: boolean) => {
    setLoadingSources(true);
    try {
      const sources = await window.titan.pullRequestSources(repo.path, manual);
      setPullSources(new Map(sources.map((source) => [source.commitId, source])));
      if (manual) showSuccess(sources.length ? `Found ${sources.length} pull request ${sources.length === 1 ? 'source' : 'sources'}.`
        : 'No matching pull request sources in the loaded history.');
    } catch (reason) {
      if (manual) setSidebarError(message(reason));
    } finally {
      setLoadingSources(false);
    }
  }, [repo.path, showSuccess]);

  useEffect(() => {
    if (attemptedSourceLookup.current || !repo.remotes.length) return;
    attemptedSourceLookup.current = true;
    void loadPullRequestSources(false);
  }, [loadPullRequestSources, repo.remotes.length]);

  async function abortMerge(pending: PendingAbort) {
    setPendingAbort(undefined);
    setAborting(true);
    try {
      const result = await window.titan.abortMerge(repo.path, pending.expected, pending.squash);
      if ('repo' in result) {
        branchChanged(result.repo, true);
        showSuccess('Merge aborted.');
      } else {
        clearFile();
        setSidebarError(`Merge aborted. Reopen the repository to refresh its history.\n${result.refreshError}`);
      }
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      await refreshChanges(true);
      setAborting(false);
    }
  }

  async function runCommitOperation(action: CommitOperationAction) {
    setCommitToApply(undefined);
    setCommitToAbort(undefined);
    setApplyingCommit(true);
    const operation = action.kind === 'start' ? action.operation : action.pending.operation;
    const label = commitOperationLabels[operation];
    try {
      const result = await window.titan.commitOperation(repo.path, action);
      if ('repo' in result) branchChanged(result.repo, !result.error || result.repo.head !== repo.head || result.repo.branch !== repo.branch);
      const updated = await refreshChanges(true);
      const pending = updated?.commitOperation?.operation === operation &&
        (action.kind !== 'start' || updated.commitOperation.id === action.id);
      const hasConflicts = pending && updated?.unstaged.some(({ status }) => status === 'U');
      if (pending) selectCommit(null);
      const feedback = action.kind === 'abort' ? `${label} aborted.`
        : operation === 'revert' ? 'Commit reverted.' : 'Commit cherry-picked.';
      const error = action.kind !== 'abort' && hasConflicts
        ? `${label} has conflicts. Resolve the files in Local Changes to continue.` : result.error;
      if ('refreshError' in result) setSidebarError(`${error ?? feedback}\nCould not refresh the commit history.\n${result.refreshError}`);
      else if (error) setSidebarError(error);
      else showSuccess(feedback);
    } catch (reason) {
      setSidebarError(message(reason));
      await refreshChanges(true);
    } finally {
      setApplyingCommit(false);
    }
  }

  async function createTag(target: Commit, name: string, tagMessage?: string) {
    setCommitToTag(undefined);
    setApplyingCommit(true);
    try {
      const result = await window.titan.createTag(repo.path, target.id, name, tagMessage);
      if ('repo' in result) {
        onRepositoryUpdate(result.repo);
        showSuccess(`Created tag ${name}.`);
      } else setSidebarError(`Created tag ${name}.\nCould not refresh the commit history.\n${result.refreshError}`);
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      setApplyingCommit(false);
    }
  }

  async function saveCommitMessage(target: NonNullable<typeof commitToEdit>, text: string) {
    setCommitToEdit(undefined);
    setApplyingCommit(true);
    try {
      const result = await window.titan.editCommitMessage(repo.path, target.commit.id, text, target.branch, target.head);
      if ('repo' in result) {
        onRepositoryUpdate(result.repo);
        if (result.id) selectCommit(result.id);
        else if (typeof selected === 'string' && selected && !result.repo.commits.some(({ id }) => id === selected)) selectCommit(result.repo.head);
      }
      if ('refreshError' in result) setSidebarError(`${result.error ?? 'Commit message updated.'}\nCould not refresh the commit history.\n${result.refreshError}`);
      else if (result.error) setSidebarError(result.error);
      else showSuccess('Commit message updated.');
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      setApplyingCommit(false);
    }
  }

  async function resetToCommit(target: NonNullable<typeof commitToReset>) {
    setCommitToReset(undefined);
    setApplyingCommit(true);
    const feedback = `Reset ${target.branch || 'HEAD'} to ${target.commit.id.slice(0, 7)}.`;
    try {
      const result = await window.titan.resetToCommit(repo.path, target.commit.id, target.mode, target.branch, target.head);
      if ('repo' in result) {
        onRepositoryUpdate(result.repo);
        if (!result.error) selectCommit(target.commit.id);
      }
      if ('refreshError' in result) setSidebarError(`${result.error ?? feedback}\nCould not refresh the commit history.\n${result.refreshError}`);
      else if (result.error) setSidebarError(result.error);
      else showSuccess(feedback);
    } catch (reason) {
      setSidebarError(message(reason));
    } finally {
      await refreshChanges(true);
      setApplyingCommit(false);
    }
  }

  async function conflictResolved(previous: FileSelection) {
    const updated = await refreshChanges(true);
    if (!updated) return;
    const remaining = updated.unstaged.filter(({ status }) => status === 'U');
    const index = conflicts.findIndex(({ path }) => path === previous.path);
    const next = remaining[Math.min(Math.max(0, index), remaining.length - 1)];
    replaceDiff(previous, next ? { group: 'unstaged', path: next.path } : undefined);
  }

  async function runStash(action: StashAction) {
    if (stashBusy || syncing) return false;
    setStashBusy(true);
    try {
      const result = await window.titan.stash(repo.path, action);
      stashListChanged(result.stashes, action.kind === 'drop' && !result.error ? action : undefined);
      if (result.error) setSidebarError(result.error);
      if (result.feedback) showSuccess(result.feedback);
      return Boolean(result.feedback);
    } catch (reason) {
      setSidebarError(message(reason));
      return false;
    } finally {
      if (action.kind !== 'drop' && action.kind !== 'rename') {
        setFile((current) => current && 'group' in current ? undefined : current);
        void refreshChanges(true);
      }
      setStashBusy(false);
    }
  }

  function openStashMenu(event: MouseEvent, entry: StashEntry) {
    event.preventDefault();
    if (stashBusy || syncing) return;
    void window.titan.stashMenu(repo.path, entry.selector, entry.id).catch((reason) => setSidebarError(message(reason)));
  }

  return <>
    <div className="repository-actions" role="group" aria-label="Repository actions">
      <div className="remote-actions" role="group" aria-label="Remote actions">
        <button type="button" className="action-button" disabled={Boolean(syncing)} title={destination ? `Pull from ${destination}` : undefined}
          onClick={() => void pull()}><ActionIcon name="pull" />{syncing === 'pull' ? 'Pulling…' : 'Pull'}</button>
        <button type="button" className="action-button" disabled={Boolean(syncing)} title={destination ? `Push to ${destination}` : undefined}
          onClick={onPush}><ActionIcon name="push" />{syncing === 'push' ? 'Pushing…' : 'Push'}</button>
      </div>
      <button type="button" className="action-button" disabled={!repo.head || stashBusy || Boolean(syncing)}
        title={!repo.head ? 'Create a commit before stashing changes.' : undefined}
        onClick={() => void runStash({ kind: 'save', message: '', includeUntracked: true })}>
        <ActionIcon name="stash" />Stash
      </button>
      {stash && <>
        <button type="button" className="action-button" disabled={stashBusy || Boolean(syncing)} title={`Apply ${stash.selector}`}
          onClick={() => void runStash({ kind: 'apply', selector: stash.selector, id: stash.id })}>
          <ActionIcon name="stash" />Apply stash
        </button>
        <button type="button" className="action-button" disabled={stashBusy || Boolean(syncing)} title={`Pop ${stash.selector}`}
          onClick={() => void runStash({ kind: 'pop', selector: stash.selector, id: stash.id })}>
          <ActionIcon name="stash" />Pop stash
        </button>
        <button type="button" className="action-button" disabled={stashBusy || Boolean(syncing)} title={`Remove ${stash.selector}`}
          onClick={() => setStashToRemove(stash)}>
          <ActionIcon name="stash" />Remove stash
        </button>
      </>}
      <button type="button" className="action-button" aria-expanded={actionForm?.mode === 'create'} disabled={Boolean(syncing)}
        onClick={() => setActionForm((current) => current?.mode === 'create' ? undefined : { mode: 'create', name: '' })}>
        <ActionIcon name="branch" />New branch
      </button>
      {(conflicts.length > 0 || mergeToAbort || pendingCommitOperation) && <button type="button" className={`conflict-indicator${conflicts.length ? ' unresolved' : ''}`}
        disabled={aborting || applyingCommit}
        onClick={() => {
          selectCommit(null);
          if (conflicts[0]) setFile({ group: 'unstaged', path: conflicts[0].path });
        }}>
        {conflicts.length > 0 ? `${conflicts.length} ${pendingCommitOperation ? `${pendingCommitOperation.operation} ` : mergeToAbort ? 'merge ' : ''}${conflicts.length === 1 ? 'conflict' : 'conflicts'}`
          : pendingCommitOperation ? `${commitOperationLabels[pendingCommitOperation.operation]} in progress`
            : mergeToAbort?.squash ? 'Squash ready to commit' : 'Merge ready to commit'}
      </button>}
      {mergeToAbort && <button type="button" className="action-button abort-merge" disabled={aborting || Boolean(syncing)}
        onClick={() => setPendingAbort(mergeToAbort)}>{aborting ? 'Aborting…' : 'Abort merge'}</button>}
      {pendingCommitOperation && <>
        <button type="button" className="action-button" disabled={applyingCommit || Boolean(syncing) || conflicts.length > 0}
          onClick={() => void runCommitOperation({ kind: 'continue', pending: pendingCommitOperation })}>Continue {pendingCommitOperation.operation}</button>
        <button type="button" className="action-button abort-operation" disabled={applyingCommit || Boolean(syncing)}
          onClick={() => setCommitToAbort(pendingCommitOperation)}>Abort {pendingCommitOperation.operation}</button>
      </>}
    </div>
    <div className="workspace" ref={workspace} hidden={Boolean(fileHistory)}>
      <Sidebar repo={repo} selected={commit?.id ?? ''} selectedBranch={selectedBranch} solo={solo} stashes={stashes} selectedStash={stash} actionForm={actionForm} setActionForm={setActionForm}
        onSelect={(ref, visible) => {
          const branch = ref.kind === 'tag' ? undefined : ref;
          if (visible) selectRef(ref.id, branch);
          else setSelectedBranch(branch);
        }} onSelectStash={selectStash} onBranchChanged={branchChanged}
        onMergeChanged={mergeChanged} onSuccess={showSuccess} onError={setSidebarError}
        stashControls={{ busy: stashBusy || Boolean(syncing), run: runStash, remove: setStashToRemove, menu: openStashMenu }} />
      <PaneDivider pane="references" />
      <div className="center-pane">
        <History repo={historyRepo} solo={solo && { target: solo, loading: !soloView }} onExitSolo={() => setSolo(undefined)}
          stashes={historyStashes} selected={selected} localFiles={changes ? localFiles : undefined} lineStats={lineStats}
          pullSources={pullSources} loadingSources={loadingSources} onLoadSources={() => void loadPullRequestSources(true)}
          covered={Boolean(file)} onSelect={selectCommit} onCommitMenu={openCommitMenu} onSelectStash={selectStash} onStashMenu={openStashMenu} />
        {file && <FileDiff key={`${diffKind}\0${file.path}`} path={repo.path} file={file} onClose={closeDiff}
          onDiscard={editableDiff ? () => void requestDiscardFile(editableDiff.group, editableDiff.path) : undefined}
          onDiscardHunk={canDiscardHunk ? (hunk, lineOffsets) => setHunkToDiscard({
            group: editableDiff.group, path: editableDiff.path, hunk, lineOffsets,
          }) : undefined}
          onStageHunk={canDiscardHunk ? (hunk, lineOffsets) => void changeLocalHunk({
            group: editableDiff.group, path: editableDiff.path, hunk, lineOffsets,
          }, true) : undefined}
          conflict={isConflict ? <ConflictResolver repo={repo.path} file={file.path} onResolved={() => conflictResolved(file)} onError={setSidebarError} /> : undefined} />}
      </div>
      <PaneDivider pane="details" />
      <div className="details-pane">
        {selected === null ? <LocalInspector key={repo.path} path={repo.path} changes={changes} error={changesError} refreshChanges={refreshChanges} selectedFile={file} onSelectFile={setFile}
          onFileMenu={openFileMenu} onDiscardFile={discardingFile ? undefined : requestDiscardFile}
          onDiscardAll={discardingFile ? undefined : requestDiscardAll} onReplaceDiff={replaceDiff}
          onRefresh={clearFile} onCommit={onRepositoryUpdate} onSuccess={showSuccess} onError={setSidebarError} /> :
          stash ? <StashInspector key={stash.id} path={repo.path} stash={stash} selectedFile={file && 'stashId' in file ? file : undefined} onSelectFile={setFile} onFileMenu={openFileMenu} /> :
          commit ? <Inspector key={`${repo.path}\0${commit.id}`} repo={repo} commit={commit} pullSource={pullSources.get(commit.id)} fileIndex={file && 'commitId' in file ? file.index : undefined}
            onSelectFile={setFile} onFileMenu={openFileMenu} onCommitMenu={openCommitMenu} consumeCommitSelection={consumeCommitSelection} onSuccess={showSuccess} onError={setSidebarError} /> :
          <aside className="inspector" aria-label="Commit details"><div className="pane-heading">Commit details</div><p className="panel-note">Select a commit to inspect its changes.</p></aside>}
      </div>
    </div>
    {fileHistory && <FileHistoryViewer key={`${fileHistory.path}\0${fileHistory.start ?? ''}\0${fileHistory.entries[0]?.commit.id ?? ''}`}
      repository={repo.path} history={fileHistory} onClose={closeFileHistory} onError={setSidebarError} />}
    {fileToDiscard && <Popup heading="Discard changes?" onDismiss={() => setFileToDiscard(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setFileToDiscard(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => void discardLocalFile(fileToDiscard)}>Discard changes</button>
    </>}>
      {fileToDiscard.file.status === '?' ? <>Permanently delete the untracked file <strong>{fileToDiscard.file.path}</strong>?</>
        : <>Discard {fileToDiscard.group === 'staged' ? 'staged and unstaged' : 'unstaged'} changes to{' '}
          <strong>{fileToDiscard.file.previousPath && `${fileToDiscard.file.previousPath} → `}{fileToDiscard.file.path}</strong>?</>}
    </Popup>}
    {allToDiscard && <Popup heading={`Discard all ${allToDiscard.group} changes?`} onDismiss={() => setAllToDiscard(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setAllToDiscard(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => void discardAllLocal(allToDiscard)}>Discard all</button>
    </>}>
      {allToDiscard.group === 'staged'
        ? <>Discard staged and unstaged changes to <strong>{allToDiscard.files.length}</strong> staged {allToDiscard.files.length === 1 ? 'file' : 'files'}? Files added in the index are deleted.</>
        : <>Discard unstaged changes to <strong>{allToDiscard.files.length}</strong> {allToDiscard.files.length === 1 ? 'file' : 'files'}? Staged changes are kept.</>}
      {(() => {
        const untracked = allToDiscard.files.filter(({ status }) => status === '?').length;
        return untracked > 0 && <>{'\n'}<strong>{untracked}</strong> untracked {untracked === 1 ? 'file is' : 'files are'} permanently deleted.</>;
      })()}
    </Popup>}
    {hunkToDiscard && <Popup heading={`${discardHunkLabel}?`} onDismiss={() => setHunkToDiscard(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setHunkToDiscard(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => void changeLocalHunk(hunkToDiscard)}>{discardHunkLabel}</button>
    </>}>
      {hunkToDiscard.lineOffsets ? `Discard the selected lines from this ${hunkToDiscard.group} hunk in `
        : `Discard this ${hunkToDiscard.group} hunk in `}
      <strong>{hunkToDiscard.path}</strong>?
      {'\n'}<code>{hunkToDiscard.hunk.split('\n', 1)[0]}</code>
    </Popup>}
    {stashToRemove && <Popup heading="Remove stash?" onDismiss={() => setStashToRemove(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setStashToRemove(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => {
        setStashToRemove(undefined);
        void runStash({ kind: 'drop', id: stashToRemove.id, selector: stashToRemove.selector });
      }}>Remove stash</button>
    </>}>Delete the saved stash <strong>{stashToRemove.selector} · {stashToRemove.summary}</strong>?</Popup>}
    {pendingAbort && <Popup heading="Abort merge?" onDismiss={() => setPendingAbort(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setPendingAbort(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => void abortMerge(pendingAbort)}>Abort merge</button>
    </>}>Conflict resolutions and edits made during this merge can be lost.</Popup>}
    {commitToApply && <CommitOperationDialog {...commitToApply}
      onDismiss={() => setCommitToApply(undefined)} onConfirm={(action) => void runCommitOperation(action)} />}
    {commitToTag && <CreateTagDialog commit={commitToTag} onDismiss={() => setCommitToTag(undefined)}
      onCreate={(name, tagMessage) => void createTag(commitToTag, name, tagMessage)} />}
    {commitToEdit && <EditMessageDialog heading="Edit commit message" label="Commit message" multiline initial={commitToEdit.message}
      note={commitToEdit.commit.id === commitToEdit.head ? undefined
        : 'The commits after this one are rewritten too. If they were pushed, the branch needs a force push.'}
      onDismiss={() => setCommitToEdit(undefined)} onSave={(text) => void saveCommitMessage(commitToEdit, text)} />}
    {commitToReset && <Popup heading="Hard reset?" onDismiss={() => setCommitToReset(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setCommitToReset(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button" onClick={() => void resetToCommit(commitToReset)}>Reset and discard changes</button>
    </>}>Move <strong>{commitToReset.branch || `detached HEAD at ${commitToReset.head.slice(0, 7)}`}</strong> to{' '}
      <strong>{commitToReset.commit.subject || '(no subject)'}</strong> (<code>{commitToReset.commit.id.slice(0, 7)}</code>)?
      Uncommitted changes and the changes of the commits after it are discarded.</Popup>}
    {stashToRename && <EditMessageDialog heading="Edit stash message" label="Stash message" initial={stashToRename.summary}
      onDismiss={() => setStashToRename(undefined)} onSave={(text) => {
        setStashToRename(undefined);
        void runStash({ kind: 'rename', selector: stashToRename.selector, id: stashToRename.id, message: text });
      }} />}
    {commitToAbort && <Popup heading={`Abort ${commitToAbort.operation}?`} onDismiss={() => setCommitToAbort(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setCommitToAbort(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button"
        onClick={() => void runCommitOperation({ kind: 'abort', pending: commitToAbort })}>Abort {commitToAbort.operation}</button>
    </>}>Conflict resolutions and edits made during this {commitToAbort.operation} can be lost.</Popup>}
    {sidebarError && <ErrorPopup error={sidebarError} onDismiss={() => setSidebarError('')} />}
    {searchMode && <RepositorySearch repo={repo} mode={searchMode} onModeChange={onSearchModeChange}
      onDismiss={onCloseSearch} onCommit={selectSearchResult} onFileHistory={openFileHistory} />}
  </>;
}

function RepositoryOpenButtons({ opening, onOpen, secondary }: {
  opening?: 'local' | 'wsl'; onOpen: (kind: 'local' | 'wsl') => void; secondary?: boolean;
}) {
  return <div className="open-repository-actions">
    <button type="button" className={`open-button${secondary ? ' secondary' : ''}`} disabled={Boolean(opening)}
      onClick={() => onOpen('local')}>{opening === 'local' ? 'Opening…' : 'Open repository'}</button>
    {window.titan.supportsWsl && <button type="button" className="open-button secondary" disabled={Boolean(opening)}
      onClick={() => onOpen('wsl')}>{opening === 'wsl' ? 'Opening WSL…' : 'Open WSL repository'}</button>}
  </div>;
}

function App() {
  const [searchMode, setSearchMode] = useState<SearchMode | null>(null);
  const [commandHistoryPreferences, setCommandHistoryPreferences] = useState(() => new Map<string | null, boolean>());
  const [session, setSession] = useState<TabSession>();
  const [opening, setOpening] = useState<'local' | 'wsl'>();
  const [error, setError] = useState('');
  const [syncStatus, setSyncStatus] = useState<Record<string, SyncStatus>>({});
  const [forcePush, setForcePush] = useState<{ path: string; branch: string; lease: string }>();
  const [successNotices, setSuccessNotices] = useState<SuccessNotice[]>([]);
  const nextNoticeId = useRef(0);
  const [publish, setPublish] = useState<{ path: string; branch: string; remote: string }>();
  const tabList = useRef<HTMLDivElement>(null);
  const [draggedTab, setDraggedTab] = useState<string>();
  const tabDrag = useRef<{ tabs: TabSession['tabs']; width: number }>(undefined);
  const active = session?.tabs.find((tab) => tab.path === session.activePath);
  const commandRepository = active?.path ?? null;
  const savedCommandHistory = useMemo(() => commandRepository !== null && readSectionOpen(commandRepository, 'commands'), [commandRepository]);
  const showCommands = commandHistoryPreferences.get(commandRepository) ?? savedCommandHistory;
  const repo = active && 'repo' in active ? active.repo : undefined;
  const sync = repo ? syncStatus[repo.path] : undefined;
  const syncNotice = sync?.branch === repo?.branch ? sync : undefined;
  const publishOptions = repo && !repo.upstream && publish?.path === repo.path && publish.branch === repo.branch ? publish : undefined;

  useEffect(() => {
    function openSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const mode = searchModeFromShortcut(event);
      const openDefault = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k';
      if (!mode && !openDefault) return;
      const target = event.target;
      // Option + digits can type symbols in macOS text fields.
      if (mode && target instanceof HTMLElement && !target.closest('.repository-search') &&
        (target.matches('input, textarea, select') || target.isContentEditable || target.closest('dialog'))) return;
      event.preventDefault();
      setSearchMode((current) => mode ?? current ?? 'sha');
    }
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, []);

  useEffect(() => {
    window.titan.session().then(setSession, (reason) => {
      setError(message(reason));
      setSession({ tabs: [], activePath: null });
    });
  }, []);

  useEffect(() => {
    tabList.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active?.path]);

  function toggleCommandHistory() {
    const open = !showCommands;
    setCommandHistoryPreferences((current) => new Map(current).set(commandRepository, open));
    if (commandRepository !== null) saveSectionOpen(commandRepository, 'commands', open);
  }

  async function update(action: () => Promise<TabSession | null>) {
    setError('');
    try {
      const next = await action();
      if (next) setSession(next);
    } catch (reason) {
      setError(message(reason));
    }
  }

  function startTabDrag(event: ReactDragEvent<HTMLDivElement>, path: string) {
    if (!session) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-git-titan-tab', path);
    tabDrag.current = { tabs: session.tabs, width: event.currentTarget.getBoundingClientRect().width };
    setDraggedTab(path);
  }

  function dragTabOver(event: ReactDragEvent<HTMLDivElement>, target: string) {
    if (!draggedTab || !tabDrag.current) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (target === draggedTab) return;
    const { left, right } = event.currentTarget.getBoundingClientRect();
    const { width } = tabDrag.current;
    setSession((current) => {
      if (!current) return current;
      const from = current.tabs.findIndex((tab) => tab.path === draggedTab);
      const to = current.tabs.findIndex((tab) => tab.path === target);
      // Swap only once the pointer would land on the dragged tab, so tabs of different widths don't flip back and forth.
      if (from === -1 || to === -1 || (to < from ? event.clientX > left + width : event.clientX < right - width)) return current;
      const tabs = [...current.tabs];
      tabs.splice(to, 0, ...tabs.splice(from, 1));
      return { ...current, tabs };
    });
  }

  function endTabDrag(event: ReactDragEvent<HTMLDivElement>, path: string) {
    const original = tabDrag.current?.tabs;
    tabDrag.current = undefined;
    setDraggedTab(undefined);
    if (!session || !original) return;
    if (event.dataTransfer.dropEffect === 'none') {
      setSession((current) => current && { ...current, tabs: original.map((tab) => current.tabs.find(({ path }) => path === tab.path) ?? tab) });
      return;
    }
    const index = session.tabs.findIndex((tab) => tab.path === path);
    if (index !== original.findIndex((tab) => tab.path === path)) void update(() => window.titan.moveTab(path, index));
  }

  async function open(kind: 'local' | 'wsl') {
    setOpening(kind);
    try {
      await update(async () => {
        const next = await window.titan.open(kind === 'wsl');
        if (next?.initialized) notifySuccess(next.initialized, 'Initialized a new Git repository in this folder.');
        return next;
      });
    } finally {
      setOpening(undefined);
    }
  }

  const updateRepository = useCallback((repo: Repository) => {
    setSession((current) => current && {
      ...current,
      tabs: current.tabs.map((tab) => tab.path === repo.path ? { path: repo.path, name: repo.name, repo } : tab),
    });
  }, []);

  function dismissSyncError() {
    if (!repo) return;
    setSyncStatus((current) => current[repo.path] ? { ...current, [repo.path]: { ...current[repo.path], error: undefined, forcePushLease: undefined } } : current);
  }

  function showSyncStatus(repo: Repository, status: Omit<SyncStatus, 'branch'>) {
    setSyncStatus((current) => ({ ...current, [repo.path]: { branch: repo.branch, ...status } }));
  }

  const notifySuccess = useCallback((path: string, text: string) => {
    const notice = { id: ++nextNoticeId.current, path, text };
    setSuccessNotices((current) => [...current.filter((entry) => entry.path !== path), notice]);
  }, []);

  const dismissSuccess = useCallback((id: number) => {
    setSuccessNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);

  async function syncRepository(repo: Repository, action: RemoteAction, remote?: string, lease?: string) {
    const label = action === 'pull' ? 'Pull' : lease ? 'Force push' : 'Push';
    setPublish(undefined);
    setForcePush(undefined);
    showSyncStatus(repo, { running: action });
    try {
      const result = await window.titan.syncBranch(repo.path, action, repo.branch, remote, lease);
      const updated = 'repo' in result ? result.repo : undefined;
      if (updated) updateRepository(updated);
      if (result.error) showSyncStatus(repo, { error: result.error, forcePushLease: result.forcePushLease });
      else if ('refreshError' in result) showSyncStatus(repo, { error: `${label} completed. Reopen the repository to refresh its history.\n${result.refreshError}` });
      else {
        showSyncStatus(repo, {});
        notifySuccess(repo.path, `${label} complete.`);
      }
      return updated;
    } catch (reason) {
      showSyncStatus(repo, { error: message(reason) });
    }
  }

  function push(repo: Repository) {
    if (!repo.branch) return showSyncStatus(repo, { error: 'Check out a local branch before pushing.' });
    if (!repo.head) return showSyncStatus(repo, { error: 'Create a commit on this branch before pushing.' });
    if (repo.upstream) return void syncRepository(repo, 'push');
    const remote = repo.remotes.includes('origin') ? 'origin' : repo.remotes[0];
    if (!remote) return showSyncStatus(repo, { error: 'This repository has no Git remotes. Configure a remote and reopen the repository to push.' });
    showSyncStatus(repo, {});
    setPublish({ path: repo.path, branch: repo.branch, remote });
  }

  return <PaneLayoutProvider>
    <header className="toolbar">
      <div className="brand"><BrandMark /> Git Titan</div>
      {active && <>
        <div ref={tabList} className="repository-tabs" role="group" aria-label="Open repositories"
          onDragOver={(event) => { if (draggedTab) event.preventDefault(); }} onDrop={(event) => { if (draggedTab) event.preventDefault(); }}>
          {session?.tabs.map((tab) => <div className="repository-tab" key={tab.path} data-active={tab.path === active.path}
            data-dragging={tab.path === draggedTab || undefined} draggable
            onDragStart={(event) => startTabDrag(event, tab.path)} onDragOver={(event) => dragTabOver(event, tab.path)}
            onDragEnd={(event) => endTabDrag(event, tab.path)}>
            <button type="button" className="tab-label truncate" title={tab.path} aria-pressed={tab.path === active.path}
              onClick={() => void update(() => window.titan.activate(tab.path))}>{tab.name}</button>
            {'repo' in tab && tab.repo.wslDistro && <span className="wsl-tab-label" title={`Git runs in ${tab.repo.wslDistro}`}>WSL</span>}
            <button type="button" className="close-icon tab-close" aria-label={`Close ${tab.name}`} title={`Close ${tab.name}`}
              onClick={() => void update(() => window.titan.close(tab.path))} />
          </div>)}
        </div>
        <button type="button" className="repository-search-trigger" aria-label="Search" onClick={() => setSearchMode('sha')}
          aria-keyshortcuts={window.titan.isMac ? 'Meta+K' : 'Control+K'}>
          Search <kbd>{window.titan.isMac ? <span className="shortcut-symbol">⌘</span> : 'Ctrl+'}K</kbd>
        </button>
        <RepositoryOpenButtons opening={opening} onOpen={open} secondary />
      </>}
    </header>
    {(error || syncNotice?.error || publishOptions) && <div className="notice-area">
      <ErrorMessage className="notice error" message={error} onDismiss={() => setError('')} />
      {syncNotice?.error && <ErrorMessage className="notice error" message={syncNotice.error} onDismiss={dismissSyncError}>
        {repo && syncNotice.forcePushLease && !syncNotice.running && <div className="notice-actions">
          <span>Your branch and {upstreamName(repo) ?? 'its upstream'} have diverged.</span>
          <button type="button" className="refresh-changes danger-button"
            onClick={() => setForcePush({ path: repo.path, branch: repo.branch, lease: syncNotice.forcePushLease! })}>Force push with lease…</button>
        </div>}
      </ErrorMessage>}
      {repo && publishOptions && <form className="notice publish-form" aria-label="Push to a remote"
        onSubmit={(event) => { event.preventDefault(); void syncRepository(repo, 'push', publishOptions.remote); }}>
        <span className="truncate" title={repo.branch}>Publish <strong>{repo.branch}</strong></span>
        <label>Remote<select value={publishOptions.remote} onChange={(event) => setPublish({ ...publishOptions, remote: event.target.value })}>
          {repo.remotes.map((remote) => <option key={remote}>{remote}</option>)}
        </select></label>
        <button type="button" className="refresh-changes" onClick={() => setPublish(undefined)}>Cancel</button>
        <button type="submit" className="open-button">Push and set upstream</button>
      </form>}
    </div>}
    {/* Sorted so reordering tabs never moves a workspace's DOM, which would lose its scroll positions. */}
    {session && [...session.tabs].sort((a, b) => a.path < b.path ? -1 : 1).map((tab) => <Activity key={tab.path} mode={tab.path === session.activePath ? 'visible' : 'hidden'}>
      {'repo' in tab ? <RepositoryWorkspace repo={tab.repo} syncing={syncStatus[tab.path]?.running} onRepositoryUpdate={updateRepository}
        searchMode={tab.path === session.activePath ? searchMode : null} onSearchModeChange={setSearchMode} onCloseSearch={() => setSearchMode(null)}
        onSuccess={notifySuccess}
        onPull={() => syncRepository(tab.repo, 'pull')} onPush={() => push(tab.repo)} /> : <section className="welcome">
        <div className="welcome-card">
          <h1>Repository unavailable</h1>
          <p>{tab.path}</p>
          <p>{tab.error}</p>
        </div>
      </section>}
    </Activity>)}
    {!active && <section className="welcome">
      <div className="welcome-card">
        <BrandMark />
        {session ? <>
          <h1>Open a repository</h1>
          <p>Browse branches, follow commit history, and inspect file changes in a local Git repository.</p>
          <RepositoryOpenButtons opening={opening} onOpen={open} />
        </> : <p role="status">Restoring repositories…</p>}
      </div>
    </section>}
    {searchMode && !repo && <RepositorySearch mode={searchMode} onModeChange={setSearchMode} onDismiss={() => setSearchMode(null)} />}
    <footer className="app-footer">
      <div className="statusbar">
        <button type="button" className="command-toggle" aria-expanded={showCommands} aria-controls={showCommands ? 'command-history' : undefined}
          onClick={toggleCommandHistory}>Command history <span aria-hidden="true">{showCommands ? '▾' : '▴'}</span></button>
        {repo ? <><span className="truncate" title={repo.path}>{repo.path}</span><span>{repo.branch || 'Detached HEAD'}</span><span>{repo.commits.length}{repo.hasOlderCommits ? '+' : ''} commits</span></> : <span>{active ? 'Repository unavailable' : session ? 'No repository open' : ''}</span>}
        {window.titan.version && <span className="app-version">Git Titan v{window.titan.version}</span>}
      </div>
      {showCommands && <>
        <CommandHistory key={commandRepository ?? ''} repository={commandRepository} />
        <PaneDivider pane="command-history" />
      </>}
    </footer>
    {repo && forcePush?.path === repo.path && forcePush.branch === repo.branch && <Popup heading="Force push?" onDismiss={() => setForcePush(undefined)} actions={<>
      <button className="open-button secondary" type="button" autoFocus onClick={() => setForcePush(undefined)}>Cancel</button>
      <button className="open-button danger-button" type="button"
        onClick={() => void syncRepository(repo, 'push', undefined, forcePush.lease)}>Force push</button>
    </>}>
      Replace <strong>{upstreamName(repo)}</strong> with your local <strong>{repo.branch}</strong>?{'\n\n'}
      Commits on the remote branch that are not in your branch, starting from <code>{forcePush.lease.slice(0, 7)}</code>, will be removed from it.
      The push is refused if the remote branch no longer points to the commit shown above.
    </Popup>}
    <div className="toast-area">
      {successNotices.map((notice) => <SuccessToast key={notice.id} notice={notice} hidden={notice.path !== repo?.path} onDismiss={dismissSuccess} />)}
    </div>
  </PaneLayoutProvider>;
}

createRoot(document.getElementById('root')!).render(<App />);
