import { Activity, useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type MouseEvent, type SetStateAction } from 'react';
import { createRoot } from 'react-dom/client';
import { laneWidth, layoutGraph, rowHeight, type GraphRow } from './graph';
import type { ChangedFile, ChangeGroup, Commit, CommitAgent, CommitDetails, LocalChanges, Ref, RemoteAction, Repository, RepositoryUpdate, StashAction, StashDetails, StashEntry, StashGroup, TabSession } from './shared';
import './style.css';

const colors = ['#96d8a2', '#87b8f5', '#d4a4fa', '#efb479', '#70cecb', '#ec91a8'];
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', '?': 'Untracked', U: 'Unmerged' };

type StashFileSelection = { path: string; stashId: string; stashGroup: StashGroup; index: number };
type FileSelection = ({ path: string } & ({ commitId: string; index: number } | { group: ChangeGroup })) | StashFileSelection;
type HistorySelection = string | null | StashEntry;
type SelectFile = (file: FileSelection) => void;
type SuccessNotice = { text: string; expiresAt: number };
type SyncStatus = { branch: string; running?: RemoteAction; error?: string; feedback?: SuccessNotice };
type RepositoryForm = { mode: 'create'; name: string } | { mode: 'rename'; oldName: string; name: string } | { mode: 'stash' };
const stashGroups = [{ group: 'staged', label: 'Staged' }, { group: 'unstaged', label: 'Unstaged' }, { group: 'untracked', label: 'Untracked' }] as const;

function sameStash(left: StashEntry | undefined, right: StashEntry) {
  return left?.id === right.id && left.selector === right.selector;
}

function successNotice(text: string): SuccessNotice {
  return { text, expiresAt: Date.now() + 5_000 };
}

function SuccessMessage({ notice, onDismiss, className }: { notice: SuccessNotice; onDismiss: () => void; className: string }) {
  useEffect(() => {
    const timer = window.setTimeout(onDismiss, Math.max(0, notice.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [notice.expiresAt, onDismiss]);

  return <div className={`success-message ${className}`}>
    <span role="status">{notice.text}</span>
    <button type="button" className="close-icon success-close" aria-label="Dismiss success message" title="Dismiss success message" onClick={onDismiss} />
  </div>;
}

function ErrorPopup({ error, onDismiss }: { error: string; onDismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();

  useEffect(() => {
    const popup = dialog.current!;
    popup.showModal();
    return () => popup.close();
  }, []);

  function dismiss() {
    dialog.current?.close();
    onDismiss();
  }

  return <dialog ref={dialog} className="error-popup" role="alertdialog" aria-labelledby={title} aria-describedby={description}
    onCancel={(event) => { event.preventDefault(); dismiss(); }}>
    <h2 id={title}>Git error</h2>
    <p id={description}>{error}</p>
    <footer><button className="open-button" type="button" onClick={dismiss}>Close</button></footer>
  </dialog>;
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function BrandMark() {
  return <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>;
}

function ActionIcon({ name }: { name: 'pull' | 'push' | 'stash' | 'branch' }) {
  return <span className={`action-icon icon-${name}`} aria-hidden="true">{name === 'branch' && <i />}</span>;
}

function GraphCell({ row, width }: { row: GraphRow; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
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

    for (const edge of row.edges) {
      ctx.strokeStyle = colors[edge.color % colors.length];
      ctx.beginPath();
      ctx.moveTo(x(edge.from), edge.startsAtCommit ? middle : 0);
      if (edge.from === edge.to) ctx.lineTo(x(edge.to), rowHeight);
      else ctx.bezierCurveTo(x(edge.from), middle + 13, x(edge.to), middle + 4, x(edge.to), rowHeight);
      ctx.stroke();
    }

    ctx.strokeStyle = colors[row.color % colors.length];
    if (row.incoming) {
      ctx.beginPath();
      ctx.moveTo(x(row.lane), 0);
      ctx.lineTo(x(row.lane), middle);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x(row.lane), middle, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#14191e';
    ctx.fill();
    ctx.stroke();
  }, [row, width]);

  return <canvas aria-hidden="true" ref={canvas} style={{ width, height: rowHeight }} />;
}

function StashSection({ repo, stashes, selected, showForm, closeForm, onSelect, onListChanged, onChange, onError }: {
  repo: Repository;
  stashes?: StashEntry[];
  selected?: StashEntry;
  showForm: boolean;
  closeForm: () => void;
  onSelect: (entry: StashEntry) => void;
  onListChanged: (entries: StashEntry[]) => void;
  onChange: () => void;
  onError: (error: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<SuccessNotice>();
  const section = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!showForm || !section.current) return;
    section.current.open = true;
    section.current.querySelector('input')?.focus();
  }, [showForm]);

  useEffect(() => {
    let active = true;
    window.titan.stashes(repo.path).then((value) => { if (active) onListChanged(value); }, (reason) => { if (active) onError(message(reason)); });
    return () => { active = false; };
  }, [repo.path, onListChanged, onError]);

  async function run(action: StashAction) {
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await window.titan.stash(repo.path, action);
      onListChanged(result.stashes);
      if (result.error) onError(result.error);
      if (result.feedback) {
        setFeedback(successNotice(result.feedback));
        if (action.kind === 'save') {
          closeForm();
          setDraft('');
          setIncludeUntracked(false);
        }
      }
    } catch (reason) {
      onError(message(reason));
    } finally {
      onChange();
      setBusy(false);
    }
  }

  return <details className="stash-section" ref={section} open>
    <summary>Stashes {stashes && <span>{stashes.length}</span>}</summary>
    {showForm && <form className="branch-form stash-form" onSubmit={(event) => {
      event.preventDefault();
      void run({ kind: 'save', message: draft, includeUntracked });
    }}>
      <label>Stash message (optional)<input type="text" value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)} /></label>
      <label className="stash-option"><input type="checkbox" checked={includeUntracked} disabled={busy}
        onChange={(event) => setIncludeUntracked(event.target.checked)} /> Include untracked files</label>
      <div>
        <button type="button" className="refresh-changes" disabled={busy} onClick={closeForm}>Cancel</button>
        <button type="submit" className="refresh-changes" disabled={busy}>Save stash</button>
      </div>
    </form>}
    {feedback && <SuccessMessage notice={feedback} className="stash-feedback"
      onDismiss={() => setFeedback((current) => current === feedback ? undefined : current)} />}
    {stashes?.length ? <ul className="stash-list">
      {stashes.map((entry) => <li key={`${entry.selector}:${entry.id}`}>
        <button type="button" className="stash-select" aria-pressed={sameStash(selected, entry)} onClick={() => onSelect(entry)}>
          <code title={entry.id}>{entry.selector}</code>
          <span className="truncate" title={entry.summary}>{entry.summary}</span>
        </button>
        <div className="stash-actions">
          <button type="button" className="refresh-changes" disabled={busy} aria-label={`Apply ${entry.selector}`}
            onClick={() => void run({ kind: 'apply', selector: entry.selector, id: entry.id })}>Apply</button>
          <button type="button" className="refresh-changes" disabled={busy} aria-label={`Pop ${entry.selector}`}
            onClick={() => void run({ kind: 'pop', selector: entry.selector, id: entry.id })}>Pop</button>
        </div>
      </li>)}
    </ul> : null}
  </details>;
}

function Sidebar({ repo, selected, stashes, selectedStash, actionForm, setActionForm, onSelect, onSelectStash, onStashListChanged, onBranchChanged, onStashChange, onError }: {
  repo: Repository;
  selected: string;
  stashes?: StashEntry[];
  selectedStash?: StashEntry;
  actionForm?: RepositoryForm;
  setActionForm: Dispatch<SetStateAction<RepositoryForm | undefined>>;
  onSelect: (id: string) => void;
  onSelectStash: (entry: StashEntry) => void;
  onStashListChanged: (entries: StashEntry[]) => void;
  onBranchChanged: (repo: Repository, switched: boolean) => void;
  onStashChange: () => void;
  onError: (error: string) => void;
}) {
  const form = actionForm?.mode === 'stash' ? undefined : actionForm;
  const branchName = form?.name ?? '';
  const [busy, setBusy] = useState(false);
  const available = new Set(repo.commits.map(({ id }) => id));
  const groups = [{ label: 'Local branches', kind: 'branch' }, { label: 'Remote branches', kind: 'remote' }, { label: 'Tags', kind: 'tag' }];

  useEffect(() => window.titan.onRenameBranch((path, branch) => {
    if (path !== repo.path || busy) return;
    setActionForm({ mode: 'rename', oldName: branch, name: branch });
  }), [repo.path, busy, setActionForm]);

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
      await window.titan.branchMenu(repo.path, branch, kind);
    } catch (reason) {
      onError(message(reason));
    }
  }

  function submitBranch() {
    const name = branchName.trim();
    if (!name || !form) return;
    if (form.mode === 'rename') {
      if (name !== form.oldName) void changeBranch(() => window.titan.renameBranch(repo.path, form.oldName, name), 'rename');
    } else {
      void changeBranch(() => window.titan.switchBranch(repo.path, name, true), 'create');
    }
  }

  return <aside className="sidebar" aria-label="Repository references">
    <div className="pane-heading">References</div>
    {form && <form className="branch-form" onSubmit={(event) => { event.preventDefault(); submitBranch(); }}>
      <label>{form.mode === 'rename' ? 'New branch name' : 'Branch name'}
        <input key={form.mode} type="text" autoFocus required value={branchName} disabled={busy}
          onFocus={(event) => { if (form.mode === 'rename') event.currentTarget.select(); }}
          onChange={(event) => setActionForm({ ...form, name: event.target.value })} />
      </label>
      <div>
        <button className="refresh-changes" type="button" disabled={busy} onClick={() => setActionForm(undefined)}>Cancel</button>
        <button className="refresh-changes" type="submit" disabled={busy || !branchName.trim() || (form.mode === 'rename' && branchName.trim() === form.oldName)}>
          {form.mode === 'rename' ? 'Rename' : 'Create'}
        </button>
      </div>
    </form>}
    <StashSection repo={repo} stashes={stashes} selected={selectedStash} showForm={actionForm?.mode === 'stash'}
      onSelect={onSelectStash} onListChanged={onStashListChanged} onChange={onStashChange} onError={onError}
      closeForm={() => setActionForm((current) => current?.mode === 'stash' ? undefined : current)} />
    {groups.map(({ label, kind }) => {
      const refs = repo.refs.filter((ref) => ref.kind === kind);
      const currentWithoutCommits = kind === 'branch' && !repo.head ? repo.branch : '';
      return <details key={kind} open>
        <summary>{label}<span>{refs.length + (currentWithoutCommits ? 1 : 0)}</span></summary>
        {currentWithoutCommits && <button type="button" className="reference" aria-current="true" title="Current branch · No commits yet"
          onContextMenu={(event) => void openBranchMenu(event, currentWithoutCommits, 'branch')}>
          <span className="ref-icon branch" aria-hidden="true">⑂</span>
          <span className="truncate">{currentWithoutCommits}</span>
          <span className="head-dot" role="img" aria-label="Current branch" />
        </button>}
        {refs.map((ref) => {
          const local = ref.kind === 'branch';
          const current = local && ref.name === repo.branch;
          const visible = available.has(ref.id);
          return <button className="reference" key={ref.name} type="button"
            disabled={local ? busy : ref.kind === 'tag' && !visible} aria-current={(local ? current : ref.id === selected) ? 'true' : undefined}
            title={local ? `${ref.name} · ${current ? 'Current branch' : 'Double-click or press Enter to switch'}` : visible ? ref.name : `${ref.name} is outside the loaded history`}
            onClick={(event) => {
              if (local && event.detail === 0 && !current) void changeBranch(() => window.titan.switchBranch(repo.path, ref.name, false), 'switch');
              else if (visible) onSelect(ref.id);
            }}
            onDoubleClick={local && !current ? () => void changeBranch(() => window.titan.switchBranch(repo.path, ref.name, false), 'switch') : undefined}
            onContextMenu={ref.kind === 'tag' ? undefined : (event) => void openBranchMenu(event, ref.name, local ? 'branch' : 'remote')}>
            <span className={`ref-icon ${ref.kind}`} aria-hidden="true">{ref.kind === 'tag' ? '◇' : '⑂'}</span>
            <span className="truncate">{ref.name}</span>
            {current && <span className="head-dot" aria-hidden="true" />}
          </button>;
        })}
      </details>;
    })}
  </aside>;
}

function History({ repo, stashes, selected, hasLocalChanges, covered, onSelect, onSelectStash }: {
  repo: Repository;
  stashes?: StashEntry[];
  selected: HistorySelection;
  hasLocalChanges: boolean;
  covered: boolean;
  onSelect: (id: string | null) => void;
  onSelectStash: (entry: StashEntry) => void;
}) {
  const graph = useMemo(() => layoutGraph(repo.commits), [repo]);
  const selectedStash = selected && typeof selected === 'object' ? selected : undefined;
  const columnStyle = { minWidth: graph.width + 314 };
  const refs = useMemo(() => {
    const byCommit = new Map<string, Ref[]>();
    for (const ref of repo.refs) {
      const list = byCommit.get(ref.id) ?? [];
      list.push(ref);
      byCommit.set(ref.id, list);
    }
    return byCommit;
  }, [repo]);

  return <section className="history" aria-label="Commit history" inert={covered}>
    <div className="pane-heading">Commit history</div>
    <div className="history-scroll">
        <div className="columns" style={columnStyle}><span style={{ width: graph.width }}>Graph</span><span>Commit</span><span>Author</span><span>Date</span><span>SHA</span></div>
        {hasLocalChanges && <button type="button" className="graph-work-row columns" style={columnStyle} aria-pressed={selected === null} onClick={() => onSelect(null)}>
          <span className="graph-entry-icon" style={{ width: graph.width }} aria-hidden="true"><span className="local-node" /></span>
          <span className="truncate">Local Changes</span><span /><span /><span />
        </button>}
        {stashes?.map((entry) => <button type="button" key={`${entry.selector}:${entry.id}`} data-stash-selector={entry.selector}
          className="graph-work-row stash-row columns" style={columnStyle} aria-pressed={sameStash(selectedStash, entry)} onClick={() => onSelectStash(entry)}>
          <span className="graph-entry-icon" style={{ width: graph.width }}><ActionIcon name="stash" /></span>
          <span className="commit-summary"><code className="stash-selector">{entry.selector}</code><span className="truncate" title={entry.summary}>{entry.summary}</span></span>
          <span /><span /><code className="row-meta">{entry.id.slice(0, 7)}</code>
        </button>)}
        {repo.commits.length === 0 && <p className="panel-note">This repository has no commits yet.</p>}
        {repo.commits.map((commit, index) => {
          const labels = refs.get(commit.id) ?? [];
          return <button type="button" key={commit.id} data-commit-id={commit.id} className="commit-row columns" style={columnStyle}
            aria-pressed={selected === commit.id} onClick={() => onSelect(commit.id)}>
            <GraphCell row={graph.rows[index]} width={graph.width} />
            <span className="commit-summary">
              {labels.slice(0, 2).map((ref) => <span key={`${ref.kind}/${ref.name}`} className={`ref-label ${ref.kind}`} title={ref.name}>{ref.name}</span>)}
              {labels.length > 2 && <span className="more-refs" title={labels.slice(2).map((ref) => ref.name).join(', ')}>+{labels.length - 2}</span>}
              <span className="truncate" title={commit.subject}>{commit.subject || '(no subject)'}</span>
            </span>
            <span className="truncate row-meta">{commit.author}</span><time className="row-meta" dateTime={commit.date}>{shortDate.format(new Date(commit.date))}</time>
            <code className="row-meta">{commit.id.slice(0, 7)}</code>
          </button>;
        })}
        {repo.hasOlderCommits && <p className="panel-note">Showing the latest {repo.commits.length} commits.</p>}
    </div>
  </section>;
}

function Patch({ path, file }: { path: string; file: FileSelection }) {
  const [patch, setPatch] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setPatch(undefined);
    setError('');
    const result = 'stashId' in file ? window.titan.stashDiff(path, file.stashId, file.stashGroup, file.index)
      : 'group' in file ? window.titan.localDiff(path, file.group, file.path) : window.titan.diff(path, file.commitId, file.index);
    result.then((value) => { if (active) setPatch(value); }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [path, file]);

  if (error) return <p className="panel-note error" role="alert">{error}</p>;
  if (!patch) return <p className="panel-note">{patch === undefined ? 'Loading diff…' : 'No patch to display.'}</p>;
  // ponytail: bound the initial diff DOM. Add virtualization when browsing larger patches is needed.
  const characterLimit = 500_000;
  const lineLimit = 5_000;
  const lines = patch.slice(0, characterLimit).replace(/\n$/, '').split('\n', lineLimit + 1);
  const truncated = patch.length > characterLimit || lines.length > lineLimit;
  return <pre aria-label="File diff" className="patch"><code>{lines.slice(0, lineLimit).map((line, lineIndex) => {
    const tone = line.startsWith('@@') ? 'hunk' : line.startsWith('+') && !line.startsWith('+++ ') ? 'addition'
      : line.startsWith('-') && !line.startsWith('--- ') ? 'deletion' : '';
    return <span key={lineIndex} className={tone}>{line}{'\n'}</span>;
  })}{truncated && <span>Diff preview truncated.</span>}</code></pre>;
}

function FileButton({ file, selected, disabled, onClick }: {
  file: ChangedFile;
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { status, path, previousPath } = file;
  const label = previousPath ? `${previousPath} → ${path}` : path;
  return <button className="file" type="button" title={label} aria-pressed={selected} disabled={disabled} onClick={onClick}>
    <span className={`file-status ${status}`} title={statusLabels[status]}>{status}</span><span className="truncate">{label}</span>
  </button>;
}

function Inspector({ repo, commit, fileIndex, onSelectFile }: {
  repo: Repository;
  commit: Commit;
  fileIndex?: number;
  onSelectFile: SelectFile;
}) {
  const [details, setDetails] = useState<CommitDetails>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    window.titan.details(repo.path, commit.id).then((result) => { if (active) setDetails(result); }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [repo.path, commit.id]);

  return <aside className="inspector" aria-label="Commit details">
    <div className="pane-heading">Commit details <code title={commit.id}>{commit.id.slice(0, 7)}</code></div>
    <div className="commit-info">
      <h2>{commit.subject || '(no subject)'}</h2>
      <p>{commit.author} <span>·</span> <time dateTime={commit.date}>{longDate.format(new Date(commit.date))}</time></p>
      {details?.message.includes('\n') && <div className="commit-body">{details.message.slice(details.message.indexOf('\n') + 1).trimStart()}</div>}
    </div>
    <div className="files-heading">Changed files {details && <span>{details.files.length}</span>}</div>
    {commit.parents.length > 1 && <p className="merge-note">Compared with first parent <code>{commit.parents[0].slice(0, 7)}</code></p>}
    {error && <p className="panel-note error" role="alert">{error}</p>}
    {!details && !error && <p className="panel-note">Loading commit…</p>}
    {details?.files.length === 0 && <p className="panel-note">No changed files.</p>}
    {details && details.files.length > 0 && <div className="files">
      {details.files.map((file, index) => <FileButton key={file.path} file={file} selected={fileIndex === index}
        onClick={() => onSelectFile({ commitId: commit.id, index, path: file.path })} />)}
    </div>}
  </aside>;
}

function StashInspector({ path, stash, selectedFile, onSelectFile }: {
  path: string;
  stash: StashEntry;
  selectedFile?: StashFileSelection;
  onSelectFile: SelectFile;
}) {
  const [details, setDetails] = useState<StashDetails>();
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    window.titan.stashDetails(path, stash.id).then((value) => {
      if (active) { setDetails(value); setError(''); }
    }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [path, stash.id]);

  return <aside className="inspector" aria-label="Stash details">
    <div className="pane-heading">Stash details <code title={stash.id}>{stash.selector}</code></div>
    <div className="commit-info"><h2>{stash.summary || stash.selector}</h2></div>
    {error && <p className="panel-note error" role="alert">{error}</p>}
    {!details && !error && <p className="panel-note" role="status">Loading stash…</p>}
    {details && <div className="files">
      {stashGroups.every(({ group }) => details[group].length === 0) && <p className="panel-note">No changed files.</p>}
      {stashGroups.map(({ group, label }) => details[group].length > 0 && <section key={group} aria-label={`${label} files`}>
        <div className="files-heading">{label} files <span>{details[group].length}</span></div>
        {details[group].map((file, index) => <FileButton key={file.path} file={file}
          selected={selectedFile?.stashGroup === group && selectedFile.index === index}
          onClick={() => onSelectFile({ stashId: stash.id, stashGroup: group, index, path: file.path })} />)}
      </section>)}
    </div>}
  </aside>;
}

function LocalInspector({ path, changes, error, refreshChanges, selectedFile, onSelectFile, onReplaceDiff, onRefresh, onCommit, onError }: {
  path: string;
  changes?: LocalChanges;
  error: string;
  refreshChanges: (force?: boolean) => Promise<LocalChanges | undefined>;
  selectedFile?: FileSelection;
  onSelectFile: SelectFile;
  onReplaceDiff: (previous: FileSelection, next: FileSelection | undefined) => void;
  onRefresh: () => void;
  onCommit: (repo: Repository) => void;
  onError: (error: string) => void;
}) {
  const [operation, setOperation] = useState<'stage' | 'unstage' | 'commit' | 'generate'>();
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState<SuccessNotice>();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [agent, setAgent] = useState<CommitAgent>('codex');
  const groups = [{ group: 'staged', label: 'Staged files' }, { group: 'unstaged', label: 'Unstaged files' }] as const;
  const hasConflicts = changes?.unstaged.some(({ status }) => status === 'U');
  const canGenerate = Boolean(changes?.staged.length && !hasConflicts && !operation);
  const canCommit = canGenerate && Boolean(title.trim());

  async function run(kind: NonNullable<typeof operation>, action: () => Promise<void>, afterUpdate?: (updated: LocalChanges) => void) {
    setOperation(kind);
    setActionError('');
    setFeedback(undefined);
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
        setFeedback(successNotice(`Committed ${result.repo.head.slice(0, 7)}.`));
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
    <div className="pane-heading">Local Changes <button className="refresh-changes" type="button" disabled={Boolean(operation)}
      onClick={() => { onRefresh(); void refreshChanges(true); }}>Refresh</button></div>
    {error && <p className="panel-note error" role="alert">{error}</p>}
    {!changes && !error && <p className="panel-note" role="status">Loading local changes…</p>}
    {changes && <div className="files">
      {groups.map(({ group, label }) => <section key={group} aria-label={label}>
        <div className="files-heading">{label} <span className="file-group-actions">
          {changes[group].length}
          <button type="button" className="staging-button" disabled={Boolean(operation) || changes[group].length === 0}
            onClick={() => changeStaging(group)}>{group === 'staged' ? 'Unstage All' : 'Stage All'}</button>
        </span></div>
        {changes[group].length === 0 && <p className="panel-note">No {group} changes.</p>}
        {changes[group].map((file) => {
          const action = group === 'staged' ? 'Unstage' : 'Stage';
          return <div className="local-file-row" key={file.path}>
            <FileButton file={file} disabled={Boolean(operation)}
              selected={Boolean(selectedFile && 'group' in selectedFile && selectedFile.group === group && selectedFile.path === file.path)}
              onClick={() => onSelectFile({ group, path: file.path })} />
            <button type="button" className="staging-button" aria-label={`${action} ${file.path}`} disabled={Boolean(operation)}
              onClick={() => changeStaging(group, file.path)}>{action}</button>
          </div>;
        })}
      </section>)}
    </div>}
    <form className="commit-form" onSubmit={(event) => { event.preventDefault(); commit(); }}>
      <div className="commit-agent-controls">
        <select aria-label="Commit message agent" value={agent} disabled={Boolean(operation)} onChange={(event) => setAgent(event.target.value as CommitAgent)}>
          <option value="codex">Codex</option>
          <option value="claude">Claude Code</option>
          <option value="copilot">GitHub Copilot</option>
        </select>
        <button className="refresh-changes" type="button" disabled={!canGenerate} onClick={generate}>{operation === 'generate' ? 'Generating…' : 'Generate message'}</button>
      </div>
      <p className="commit-agent-note">Sends the staged diff to the selected agent.</p>
      <label>Commit title<input type="text" required value={title} disabled={operation === 'commit' || operation === 'generate'} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Description (optional)<textarea rows={3} value={description} disabled={operation === 'commit' || operation === 'generate'} onChange={(event) => setDescription(event.target.value)} /></label>
      {hasConflicts && <p className="commit-feedback">Resolve and stage unmerged files before committing.</p>}
      {actionError && <p className="commit-feedback error" role="alert">{actionError}</p>}
      {feedback && <SuccessMessage notice={feedback} className="commit-feedback"
        onDismiss={() => setFeedback((current) => current === feedback ? undefined : current)} />}
      <button className="commit-button" type="submit" disabled={!canCommit}>{operation === 'commit' ? 'Committing…' : 'Commit'}</button>
    </form>
  </aside>;
}

function RepositoryWorkspace({ repo, syncing, onPull, onPush, onRepositoryUpdate }: {
  repo: Repository;
  syncing?: RemoteAction;
  onPull: () => void;
  onPush: () => void;
  onRepositoryUpdate: (repo: Repository) => void;
}) {
  const [selected, setSelected] = useState<HistorySelection>(() => repo.commits.find(({ id }) => id === repo.head)?.id ?? repo.commits[0]?.id ?? '');
  const [file, setFile] = useState<FileSelection>();
  const [stashes, setStashes] = useState<StashEntry[]>();
  const [changes, setChanges] = useState<LocalChanges>();
  const [changesError, setChangesError] = useState('');
  const [sidebarError, setSidebarError] = useState('');
  const [actionForm, setActionForm] = useState<RepositoryForm>();
  const workspace = useRef<HTMLDivElement>(null);
  const statusRequest = useRef<Promise<LocalChanges | undefined> | undefined>(undefined);
  const commit = repo.commits.find(({ id }) => id === selected);
  const stash = selected && typeof selected === 'object' ? selected : undefined;
  const destination = repo.upstream ? `${repo.upstream.remote}/${repo.upstream.ref.slice('refs/heads/'.length)}` : undefined;
  const fileGroup = file && ('stashId' in file ? file.stashGroup : 'group' in file ? file.group : undefined);
  const diffKind = file && ('stashId' in file ? `${file.stashId}:${file.stashGroup}` : 'group' in file ? file.group : file.commitId);
  const hasLocalChanges = Boolean(changes?.staged.length || changes?.unstaged.length);

  const refreshChanges = useCallback((force = false) => {
    if (!force && statusRequest.current) return statusRequest.current;
    const request: Promise<LocalChanges | undefined> = window.titan.changes(repo.path).then((value) => {
      if (statusRequest.current === request) {
        setChanges(value);
        setChangesError('');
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
    function checkVisibleChanges() {
      if (!document.hidden) void refreshChanges();
    }
    window.addEventListener('focus', checkVisibleChanges);
    const timer = window.setInterval(checkVisibleChanges, 3_000);
    return () => {
      window.removeEventListener('focus', checkVisibleChanges);
      window.clearInterval(timer);
    };
  }, [repo.branch, repo.head, refreshChanges]);

  const stashListChanged = useCallback((entries: StashEntry[]) => {
    setStashes(entries);
    setSelected((current) => {
      if (!current || typeof current === 'string') return current;
      return entries.find((entry) => sameStash(current, entry)) ?? entries.find(({ id }) => id === current.id) ?? null;
    });
    setFile((current) => current && 'stashId' in current && !entries.some(({ id }) => id === current.stashId) ? undefined : current);
  }, []);

  function clearFile() {
    setFile(undefined);
  }

  function selectCommit(id: string | null) {
    clearFile();
    setSelected(id);
  }

  function selectRef(id: string) {
    selectCommit(id);
    workspace.current?.querySelector(`[data-commit-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function selectStash(entry: StashEntry) {
    clearFile();
    setSelected(entry);
    workspace.current?.querySelector(`[data-stash-selector="${CSS.escape(entry.selector)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function closeDiff() {
    workspace.current?.querySelector<HTMLButtonElement>('button.file[aria-pressed="true"]')?.focus();
    clearFile();
  }

  function replaceDiff(previous: FileSelection, next: FileSelection | undefined) {
    setFile((open) => open === previous ? next : open);
  }

  function branchChanged(next: Repository, switched: boolean) {
    onRepositoryUpdate(next);
    if (switched) selectRef(next.head);
  }

  function stashChanged() {
    setFile((current) => current && 'group' in current ? undefined : current);
    void refreshChanges(true);
  }

  return <>
    <div className="repository-actions" role="group" aria-label="Repository actions">
      <div className="remote-actions" role="group" aria-label="Remote actions">
        <button type="button" className="action-button" disabled={Boolean(syncing)} title={destination ? `Pull from ${destination}` : undefined}
          onClick={onPull}><ActionIcon name="pull" />{syncing === 'pull' ? 'Pulling…' : 'Pull'}</button>
        <button type="button" className="action-button" disabled={Boolean(syncing)} title={destination ? `Push to ${destination}` : undefined}
          onClick={onPush}><ActionIcon name="push" />{syncing === 'push' ? 'Pushing…' : 'Push'}</button>
      </div>
      <button type="button" className="action-button" aria-expanded={actionForm?.mode === 'stash'} disabled={!repo.head || Boolean(syncing)}
        title={!repo.head ? 'Create a commit before stashing changes.' : undefined}
        onClick={() => setActionForm((current) => current?.mode === 'stash' ? undefined : { mode: 'stash' })}>
        <ActionIcon name="stash" />Stash
      </button>
      <button type="button" className="action-button" aria-expanded={actionForm?.mode === 'create'} disabled={Boolean(syncing)}
        onClick={() => setActionForm((current) => current?.mode === 'create' ? undefined : { mode: 'create', name: '' })}>
        <ActionIcon name="branch" />New branch
      </button>
    </div>
    <div className="workspace" ref={workspace}>
      <Sidebar repo={repo} selected={commit?.id ?? ''} stashes={stashes} selectedStash={stash} actionForm={actionForm} setActionForm={setActionForm}
        onSelect={selectRef} onSelectStash={selectStash} onStashListChanged={stashListChanged} onBranchChanged={branchChanged}
        onStashChange={stashChanged} onError={setSidebarError} />
      <History repo={repo} stashes={stashes} selected={selected} hasLocalChanges={hasLocalChanges}
        covered={Boolean(file)} onSelect={selectCommit} onSelectStash={selectStash} />
      {file && <section className="diff" aria-label="Diff viewer">
        <div className="pane-heading diff-heading">
          <span className="truncate" title={file.path}>{file.path}{fileGroup && <small className="diff-group">{fileGroup}</small>}</span>
          <button type="button" className="close-icon close-diff" aria-label="Close diff" title="Close diff" autoFocus onClick={closeDiff} />
        </div>
        <Patch key={`${diffKind}\0${file.path}`} path={repo.path} file={file} />
      </section>}
      {selected === null ? <LocalInspector key={repo.path} path={repo.path} changes={changes} error={changesError} refreshChanges={refreshChanges} selectedFile={file} onSelectFile={setFile}
        onReplaceDiff={replaceDiff} onRefresh={clearFile} onCommit={onRepositoryUpdate} onError={setSidebarError} /> :
        stash ? <StashInspector key={stash.id} path={repo.path} stash={stash} selectedFile={file && 'stashId' in file ? file : undefined} onSelectFile={setFile} /> :
        commit ? <Inspector key={`${repo.path}\0${commit.id}`} repo={repo} commit={commit} fileIndex={file && 'commitId' in file ? file.index : undefined}
          onSelectFile={setFile} /> :
        <aside className="inspector" aria-label="Commit details"><div className="pane-heading">Commit details</div><p className="panel-note">Select a commit to inspect its changes.</p></aside>}
    </div>
    {sidebarError && <ErrorPopup error={sidebarError} onDismiss={() => setSidebarError('')} />}
  </>;
}

function App() {
  const [session, setSession] = useState<TabSession>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [syncStatus, setSyncStatus] = useState<Record<string, SyncStatus>>({});
  const [publish, setPublish] = useState<{ path: string; branch: string; remote: string }>();
  const tabList = useRef<HTMLDivElement>(null);
  const active = session?.tabs.find((tab) => tab.path === session.activePath);
  const repo = active && 'repo' in active ? active.repo : undefined;
  const sync = repo ? syncStatus[repo.path] : undefined;
  const syncNotice = sync?.branch === repo?.branch ? sync : undefined;
  const syncFeedback = syncNotice?.feedback;
  const publishOptions = repo && !repo.upstream && publish?.path === repo.path && publish.branch === repo.branch ? publish : undefined;

  useEffect(() => {
    window.titan.session().then(setSession, (reason) => {
      setError(message(reason));
      setSession({ tabs: [], activePath: null });
    });
  }, []);

  useEffect(() => {
    tabList.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active?.path]);

  async function update(action: () => Promise<TabSession | null>) {
    setError('');
    try {
      const next = await action();
      if (next) setSession(next);
    } catch (reason) {
      setError(message(reason));
    }
  }

  async function open() {
    setOpening(true);
    try {
      await update(window.titan.open);
    } finally {
      setOpening(false);
    }
  }

  function updateRepository(repo: Repository) {
    setSession((current) => current && {
      ...current,
      tabs: current.tabs.map((tab) => tab.path === repo.path ? { path: repo.path, name: repo.name, repo } : tab),
    });
  }

  function showSyncStatus(repo: Repository, status: Omit<SyncStatus, 'branch'>) {
    setSyncStatus((current) => ({ ...current, [repo.path]: { branch: repo.branch, ...status } }));
  }

  function dismissSyncNotice(path: string, notice: SuccessNotice) {
    setSyncStatus((current) => {
      const status = current[path];
      if (status?.feedback !== notice) return current;
      return { ...current, [path]: { ...status, feedback: undefined } };
    });
  }

  async function syncRepository(repo: Repository, action: RemoteAction, remote?: string) {
    const label = action === 'pull' ? 'Pull' : 'Push';
    setPublish(undefined);
    showSyncStatus(repo, { running: action });
    try {
      const result = await window.titan.syncBranch(repo.path, action, repo.branch, remote);
      if ('repo' in result) updateRepository(result.repo);
      if (result.error) showSyncStatus(repo, { error: result.error });
      else if ('refreshError' in result) showSyncStatus(repo, { error: `${label} completed. Reopen the repository to refresh its history.\n${result.refreshError}` });
      else showSyncStatus(repo, { feedback: successNotice(`${label} complete.`) });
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

  return <main className="shell">
    <header className="toolbar">
      <div className="brand"><BrandMark /> Git Titan</div>
      {active && <>
        <div ref={tabList} className="repository-tabs" role="group" aria-label="Open repositories">
          {session?.tabs.map((tab) => <div className="repository-tab" key={tab.path} data-active={tab.path === active.path}>
            <button type="button" className="tab-label truncate" title={tab.path} aria-pressed={tab.path === active.path}
              onClick={() => void update(() => window.titan.activate(tab.path))}>{tab.name}</button>
            <button type="button" className="close-icon tab-close" aria-label={`Close ${tab.name}`} title={`Close ${tab.name}`}
              onClick={() => void update(() => window.titan.close(tab.path))} />
          </div>)}
        </div>
        <button type="button" className="open-button secondary" disabled={opening} onClick={open}>{opening ? 'Opening…' : 'Open repository'}</button>
      </>}
    </header>
    {(error || syncNotice?.error || syncFeedback || publishOptions) && <div className="notice-area">
      {error && <div className="notice error" role="alert">{error}</div>}
      {syncNotice?.error && <div className="notice error" role="alert">{syncNotice.error}</div>}
      {repo && syncFeedback && <SuccessMessage notice={syncFeedback} className="notice status-notice"
        onDismiss={() => dismissSyncNotice(repo.path, syncFeedback)} />}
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
    {session?.tabs.map((tab) => <Activity key={tab.path} mode={tab.path === session.activePath ? 'visible' : 'hidden'}>
      {'repo' in tab ? <RepositoryWorkspace repo={tab.repo} syncing={syncStatus[tab.path]?.running} onRepositoryUpdate={updateRepository}
        onPull={() => void syncRepository(tab.repo, 'pull')} onPush={() => push(tab.repo)} /> : <section className="welcome">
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
          <button type="button" className="open-button" disabled={opening} onClick={open}>{opening ? 'Opening…' : 'Open repository'}</button>
        </> : <p role="status">Restoring repositories…</p>}
      </div>
    </section>}
    <footer className="statusbar">
      {repo ? <><span className="truncate" title={repo.path}>{repo.path}</span><span>{repo.branch || 'Detached HEAD'}</span><span>{repo.commits.length}{repo.hasOlderCommits ? '+' : ''} commits</span></> : <span>{active ? 'Repository unavailable' : session ? 'No repository open' : ''}</span>}
    </footer>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
