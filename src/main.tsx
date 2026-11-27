import { Activity, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { laneWidth, layoutGraph, rowHeight, type GraphRow } from './graph';
import type { ChangedFile, ChangeGroup, Commit, CommitDetails, LocalChanges, Ref, Repository, TabSession } from './shared';
import './style.css';

const colors = ['#96d8a2', '#87b8f5', '#d4a4fa', '#efb479', '#70cecb', '#ec91a8'];
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusLabels: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', '?': 'Untracked', U: 'Unmerged' };

type FileSelection = { path: string } & ({ commitId: string; index: number } | { group: ChangeGroup });
type SelectFile = (file: FileSelection) => void;

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function BrandMark() {
  return <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>;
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

function Sidebar({ repo, selected, onSelect }: { repo: Repository; selected: string; onSelect: (id: string) => void }) {
  const available = new Set(repo.commits.map(({ id }) => id));
  const groups = [{ label: 'Local branches', kind: 'branch' }, { label: 'Remote branches', kind: 'remote' }, { label: 'Tags', kind: 'tag' }];

  return <aside className="sidebar" aria-label="Repository references">
    <div className="pane-heading">References</div>
    {groups.map(({ label, kind }) => {
      const refs = repo.refs.filter((ref) => ref.kind === kind);
      const currentWithoutCommits = kind === 'branch' && !repo.head ? repo.branch : '';
      return <details key={kind} open>
        <summary>{label}<span>{refs.length + (currentWithoutCommits ? 1 : 0)}</span></summary>
        {currentWithoutCommits && <div className="reference" aria-current="true" title="Current branch · No commits yet">
          <span className="ref-icon branch" aria-hidden="true">⑂</span>
          <span className="truncate">{currentWithoutCommits}</span>
          <span className="head-dot" role="img" aria-label="Current branch" />
        </div>}
        {refs.map((ref) => <button className="reference" key={ref.name} type="button"
          disabled={!available.has(ref.id)} aria-current={ref.id === selected ? 'true' : undefined}
          title={available.has(ref.id) ? ref.name : `${ref.name} is outside the loaded history`}
          onClick={() => onSelect(ref.id)}>
          <span className={`ref-icon ${ref.kind}`} aria-hidden="true">{ref.kind === 'tag' ? '◇' : '⑂'}</span>
          <span className="truncate">{ref.name}</span>
          {ref.kind === 'branch' && ref.name === repo.branch && <span className="head-dot" aria-label="Current branch" />}
        </button>)}
      </details>;
    })}
  </aside>;
}

function History({ repo, selected, covered, onSelect }: { repo: Repository; selected: string | null; covered: boolean; onSelect: (id: string | null) => void }) {
  const graph = useMemo(() => layoutGraph(repo.commits), [repo]);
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
    <button type="button" className="local-row" aria-pressed={selected === null} onClick={() => onSelect(null)}>Local Changes</button>
    {repo.commits.length === 0 ? <p className="panel-note">This repository has no commits yet.</p> :
      <div className="history-scroll">
        <div className="columns" style={columnStyle}><span style={{ width: graph.width }}>Graph</span><span>Commit</span><span>Author</span><span>Date</span><span>SHA</span></div>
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
      </div>}
  </section>;
}

function Patch({ path, file }: { path: string; file: FileSelection }) {
  const [patch, setPatch] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setPatch(undefined);
    setError('');
    const result = 'group' in file ? window.titan.localDiff(path, file.group, file.path) : window.titan.diff(path, file.commitId, file.index);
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

function LocalInspector({ path, selectedFile, onSelectFile, onReplaceDiff, onRefresh, onCommit }: {
  path: string;
  selectedFile?: FileSelection;
  onSelectFile: SelectFile;
  onReplaceDiff: (previous: FileSelection, next: FileSelection | undefined) => void;
  onRefresh: () => void;
  onCommit: (repo: Repository) => void;
}) {
  const [changes, setChanges] = useState<LocalChanges>();
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const [operation, setOperation] = useState<'stage' | 'unstage' | 'commit'>();
  const [actionError, setActionError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const groups = [{ group: 'staged', label: 'Staged files' }, { group: 'unstaged', label: 'Unstaged files' }] as const;
  const hasConflicts = changes?.unstaged.some(({ status }) => status === 'U');
  const canCommit = Boolean(changes?.staged.length && title.trim() && !hasConflicts && !operation);

  useEffect(() => {
    let active = true;
    window.titan.changes(path).then((value) => { if (active) setChanges(value); }, (reason) => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [path, version]);

  function refresh() {
    setChanges(undefined);
    setError('');
    setVersion((current) => current + 1);
  }

  async function run(kind: NonNullable<typeof operation>, action: () => Promise<void>, afterUpdate?: (updated: LocalChanges) => void) {
    setOperation(kind);
    setActionError('');
    setFeedback('');
    let succeeded = false;
    try {
      await action();
      succeeded = true;
    } catch (reason) {
      setActionError(message(reason));
    }
    try {
      const updated = await window.titan.changes(path);
      setChanges(updated);
      setError('');
      if (succeeded) afterUpdate?.(updated);
    } catch (reason) {
      setChanges(undefined);
      setError(message(reason));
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
        setFeedback(`Committed ${result.repo.head.slice(0, 7)}.`);
      } else {
        setActionError(`Commit created. Reopen the repository to reload its history.\n${result.refreshError}`);
      }
    });
  }

  return <aside className="inspector local-inspector" aria-label="Local changes">
    <div className="pane-heading">Local Changes <button className="refresh-changes" type="button" disabled={Boolean(operation)}
      onClick={() => { onRefresh(); refresh(); }}>Refresh</button></div>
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
      <label>Commit title<input type="text" required value={title} disabled={operation === 'commit'} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>Description (optional)<textarea rows={3} value={description} disabled={operation === 'commit'} onChange={(event) => setDescription(event.target.value)} /></label>
      {hasConflicts && <p className="commit-feedback">Resolve and stage unmerged files before committing.</p>}
      {actionError && <p className="commit-feedback error" role="alert">{actionError}</p>}
      {feedback && <p className="commit-feedback" role="status">{feedback}</p>}
      <button className="commit-button" type="submit" disabled={!canCommit}>{operation === 'commit' ? 'Committing…' : 'Commit'}</button>
    </form>
  </aside>;
}

function RepositoryWorkspace({ repo, onCommit }: { repo: Repository; onCommit: (repo: Repository) => void }) {
  const [selected, setSelected] = useState<string | null>(() => repo.commits.find(({ id }) => id === repo.head)?.id ?? repo.commits[0]?.id ?? '');
  const [file, setFile] = useState<FileSelection>();
  const workspace = useRef<HTMLDivElement>(null);
  const commit = repo.commits.find(({ id }) => id === selected);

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

  function closeDiff() {
    workspace.current?.querySelector<HTMLButtonElement>('button.file[aria-pressed="true"]')?.focus();
    clearFile();
  }

  function replaceDiff(previous: FileSelection, next: FileSelection | undefined) {
    setFile((open) => open === previous ? next : open);
  }

  return <div className="workspace" ref={workspace}>
      <Sidebar repo={repo} selected={selected ?? ''} onSelect={selectRef} />
      <History repo={repo} selected={selected} covered={Boolean(file)} onSelect={selectCommit} />
      {file && <section className="diff" aria-label="Diff viewer">
        <div className="pane-heading diff-heading">
          <span className="truncate" title={file.path}>{file.path}{'group' in file && <small>{file.group === 'staged' ? 'Staged' : 'Unstaged'}</small>}</span>
          <button type="button" className="close-icon close-diff" aria-label="Close diff" title="Close diff" autoFocus onClick={closeDiff} />
        </div>
        <Patch key={`${'group' in file ? file.group : file.commitId}\0${file.path}`} path={repo.path} file={file} />
      </section>}
      {selected === null ? <LocalInspector key={repo.path} path={repo.path} selectedFile={file} onSelectFile={setFile}
        onReplaceDiff={replaceDiff} onRefresh={clearFile} onCommit={onCommit} /> :
        commit ? <Inspector key={`${repo.path}\0${commit.id}`} repo={repo} commit={commit} fileIndex={file && 'index' in file ? file.index : undefined}
          onSelectFile={setFile} /> :
        <aside className="inspector" aria-label="Commit details"><div className="pane-heading">Commit details</div><p className="panel-note">Select a commit to inspect its changes.</p></aside>}
    </div>;
}

function App() {
  const [session, setSession] = useState<TabSession>();
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const tabList = useRef<HTMLDivElement>(null);
  const active = session?.tabs.find((tab) => tab.path === session.activePath);
  const repo = active && 'repo' in active ? active.repo : undefined;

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
    {error && <div className="notice error" role="alert">{error}</div>}
    {session?.tabs.map((tab) => <Activity key={tab.path} mode={tab.path === session.activePath ? 'visible' : 'hidden'}>
      {'repo' in tab ? <RepositoryWorkspace repo={tab.repo} onCommit={updateRepository} /> : <section className="welcome">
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
