import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Commit, FileHistoryEntry, Repository } from './shared';
import { ErrorMessage } from './error-message';

const modes = {
  sha: { label: 'Commit SHA', placeholder: 'Full or abbreviated SHA', action: 'Search', shortcut: '1' },
  message: { label: 'Commit messages', placeholder: 'Text in a commit message', action: 'Search', shortcut: '2' },
  history: { label: 'File history', placeholder: 'File name or repository-relative path', action: 'Open history', shortcut: '3' },
};
export type SearchMode = keyof typeof modes;
const modeKeys = Object.keys(modes) as SearchMode[];
const resultDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function searchModeFromShortcut(event: globalThis.KeyboardEvent) {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  return modeKeys.find((mode) => event.code === `Digit${modes[mode].shortcut}` || event.key === modes[mode].shortcut);
}

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function SearchForm({ path, mode, onCommit, onFileHistory }: {
  path: string;
  mode: SearchMode;
  onCommit: (commit: Commit) => void;
  onFileHistory: (file: string, entries: FileHistoryEntry[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<string[]>();
  const [fileError, setFileError] = useState('');
  const [commits, setCommits] = useState<Commit[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLUListElement>(null);
  const config = modes[mode];

  useEffect(() => {
    input.current?.focus();
    let active = true;
    if (mode === 'history') window.titan.trackedFiles(path).then((tracked) => {
      if (active) setFiles(tracked);
    }, (reason) => {
      if (active) setFileError(errorText(reason));
    });
    return () => { active = false; request.current++; };
  }, [path, mode]);

  const term = query.trim();
  const lowerTerm = term.toLowerCase();
  const matchingFiles = mode === 'history' && term
    ? files?.filter((file) => file.toLowerCase().includes(lowerTerm)) ?? [] : [];
  const suggestions = matchingFiles.slice(0, 30);

  async function search(value: string) {
    const token = ++request.current;
    setQuery(value);
    setBusy(true);
    setCommits(undefined);
    setError('');
    try {
      if (mode === 'history') {
        const history = await window.titan.fileHistory(path, value);
        if (token !== request.current) return;
        if (history.length) onFileHistory(value, history);
        else setCommits([]);
      } else {
        const lookup = mode === 'message' ? window.titan.findCommitsByMessage : window.titan.findCommitsBySha;
        const matches = await lookup(path, value);
        if (token === request.current) setCommits(matches);
      }
    } catch (reason) {
      if (token === request.current) setError(errorText(reason));
    } finally {
      if (token === request.current) setBusy(false);
    }
  }

  function moveFocus(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(results.current?.querySelectorAll('button') ?? []);
    if (!buttons.length) return;
    const index = buttons.findIndex((button) => button === document.activeElement);
    if (index < 0 && event.key === 'ArrowUp') return;
    event.preventDefault();
    if (index === 0 && event.key === 'ArrowUp') input.current?.focus();
    else buttons[Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))]?.focus();
  }

  return <div className="search-body" onKeyDown={moveFocus}>
    <form className="search-form" onSubmit={(event) => {
      event.preventDefault();
      if (!term || busy) return;
      const sameName = matchingFiles.filter((entry) => entry.split('/').at(-1)?.toLowerCase() === lowerTerm);
      const value = matchingFiles.includes(term) || sameName.length !== 1 ? term : sameName[0];
      void search(value);
    }}>
      <input ref={input} type="search" aria-label={config.placeholder} placeholder={config.placeholder} value={query}
        spellCheck={false} autoComplete="off" onChange={(event) => {
          request.current++;
          setQuery(event.currentTarget.value);
          setBusy(false);
          setCommits(undefined);
          setError('');
        }} />
      <button type="submit" className="open-button" disabled={!term || busy}>{config.action}</button>
    </form>
    <ErrorMessage message={error} onDismiss={() => setError('')} />
    {busy && <p className="panel-note" role="status">{mode === 'history' ? 'Loading file history…' : 'Searching commits…'}</p>}
    {commits ? <>
      {commits.length > 0 ? <ul className="search-results" ref={results} aria-label="Commit results">
        {commits.map((commit) => <li key={commit.id}>
          <button type="button" onClick={() => onCommit(commit)}>
            <strong>{commit.subject || '(no subject)'}</strong>
            <span><code>{commit.id.slice(0, 7)}</code> · {commit.author} · {resultDate.format(new Date(commit.date))}</span>
          </button>
        </li>)}
      </ul> : <p className="panel-note" role="status">{mode === 'history' ? 'No commits found for this path on the current branch.' : 'No matching commits.'}</p>}
      {mode !== 'history' && commits.length === 100 && <p className="panel-note">Showing up to 100 matches.</p>}
    </> : mode === 'history' && !busy && <>
      {suggestions.length > 0 ? <ul className="search-results" ref={results} aria-label="Matching files">
        {suggestions.map((file) => <li key={file}>
          <button type="button" onClick={() => void search(file)}><code>{file}</code></button>
        </li>)}
      </ul> : <p className="panel-note">{fileError ? 'File suggestions unavailable. Enter the exact path.'
        : !files ? 'Loading tracked files…' : term ? 'No matching tracked files. You can still search an exact path.'
          : 'Choose a tracked file or enter an exact path to see its history on the current branch.'}</p>}
    </>}
  </div>;
}

export function RepositorySearch({ repo, mode, onModeChange, onDismiss, onCommit, onFileHistory }: {
  repo?: Repository;
  mode: SearchMode;
  onModeChange: (mode: SearchMode) => void;
  onDismiss: () => void;
  onCommit?: (commit: Commit) => void;
  onFileHistory?: (file: string, entries: FileHistoryEntry[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    return () => modal.close();
  }, []);

  return <dialog ref={dialog} className="repository-search" aria-labelledby={heading}
    onCancel={(event) => { event.preventDefault(); onDismiss(); }}>
    <header>
      <h2 id={heading}>Search repository</h2>
      {repo && <span className="truncate" title={repo.path}>{repo.name}</span>}
      <button type="button" className="close-icon" aria-label="Close search" onClick={onDismiss} />
    </header>
    {repo && onCommit && onFileHistory ? <>
      <div className="search-modes" role="group" aria-label="Search options">
        {modeKeys.map((key) => <button type="button" key={key} className="action-button"
          aria-pressed={mode === key} aria-label={modes[key].label} aria-keyshortcuts={`Alt+${modes[key].shortcut}`}
          onClick={() => onModeChange(key)}>
          {modes[key].label} <kbd>{window.titan.isMac ? <span className="shortcut-symbol">⌥</span> : 'Alt+'}{modes[key].shortcut}</kbd>
        </button>)}
      </div>
      <SearchForm key={mode} path={repo.path} mode={mode} onCommit={onCommit} onFileHistory={onFileHistory} />
    </> : <p className="panel-note">Open a repository to search its commits and file history.</p>}
  </dialog>;
}
