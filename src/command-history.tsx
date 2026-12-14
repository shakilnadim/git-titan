import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CommandEntry, CommandOutput } from './shared';
import { ErrorMessage } from './error-message';

function commandLine({ executable, args }: CommandEntry) {
  return [executable, ...args].map((arg) => !arg || /[\s"\u0000-\u001f]/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
}

function Output({ repository, id, status }: Pick<CommandEntry, 'repository' | 'id' | 'status'>) {
  const [output, setOutput] = useState<CommandOutput>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (status === undefined) return;
    let active = true;
    window.titan.commandOutput(repository, id).then((result) => {
      if (!active) return;
      if (result) setOutput(result);
      else setError(true);
    }, () => {
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [repository, id, status]);

  if (status === undefined) return <p className="panel-note">Command is running…</p>;
  if (error) return <ErrorMessage message="Could not load command output." />;
  if (!output) return <p className="panel-note" role="status">Loading output…</p>;
  if (!output.stdout && !output.stderr) return <p className="panel-note">No output.</p>;
  return <>
    {output.stdout && <><h3>Standard output</h3><pre>{output.stdout.replaceAll('\0', '␀')}</pre></>}
    {output.stderr && <><h3>Standard error</h3><pre>{output.stderr.replaceAll('\0', '␀')}</pre></>}
  </>;
}

export function CommandHistory({ repository }: { repository: string | null }) {
  const [entries, setEntries] = useState(() => new Map<number, CommandEntry>());
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [clearing, setClearing] = useState(false);
  const [selectedId, setSelectedId] = useState<number>();
  const list = useRef<HTMLUListElement>(null);
  const clearedBefore = useRef(0);

  useEffect(() => {
    let active = true;
    const unsubscribe = window.titan.onCommand((entry) => {
      if (entry.repository !== repository || entry.id < clearedBefore.current) return;
      setEntries((current) => new Map(current).set(entry.id, entry));
    });
    window.titan.commandHistory(repository).then((history) => {
      if (!active) return;
      setEntries((current) => {
        const next = new Map(history.map((entry) => [entry.id, entry]));
        // Keep live updates that arrived while the history request was in flight.
        for (const [id, entry] of current) {
          if (!next.has(id) || entry.status !== undefined) next.set(id, entry);
        }
        return next;
      });
      setLoaded(true);
    }, () => {
      if (active) setError('Could not load command history.');
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [repository]);

  async function clearHistory() {
    setClearing(true);
    setError('');
    try {
      const firstRemainingId = await window.titan.clearCommandHistory(repository);
      clearedBefore.current = firstRemainingId;
      setEntries((current) => new Map([...current].filter(([id]) => id >= firstRemainingId)));
      setSelectedId(undefined);
    } catch {
      setError('Could not clear command history.');
    } finally {
      setClearing(false);
    }
  }

  const newestFirst = [...entries.values()].sort((a, b) => b.id - a.id);
  const newestId = newestFirst[0]?.id;
  useLayoutEffect(() => {
    list.current?.scrollTo({ top: 0 });
  }, [newestId]);

  const selected = (selectedId === undefined ? undefined : entries.get(selectedId)) ?? newestFirst[0];
  return <section className="command-history" id="command-history" aria-label="Command history">
    <div className="command-history-actions">
      <button type="button" className="refresh-changes" disabled={!loaded || clearing || !entries.size}
        onClick={() => void clearHistory()}>Clear history</button>
    </div>
    <ErrorMessage message={error} onDismiss={() => setError('')} />
    {selected ? <>
      <ul className="command-list" aria-label="Commands" ref={list}>
        {newestFirst.map((entry) => <li key={entry.id}>
          <button type="button" aria-pressed={entry.id === selected.id} onClick={() => setSelectedId(entry.id)}>
            <code>{commandLine(entry)}</code>
            <span className={entry.status !== undefined && entry.status !== 0 ? 'error' : undefined}>
              {new Date(entry.startedAt).toLocaleTimeString()} · {
                typeof entry.status === 'number' ? `Exit ${entry.status}` : entry.status ?? 'Running'
              }
            </span>
          </button>
        </li>)}
      </ul>
      <section className="command-output" aria-label="Command output" tabIndex={0} key={selected.id}>
        <h2><code>{commandLine(selected)}</code></h2>
        {selected.cwd && <p className="command-cwd">{selected.cwd}</p>}
        <Output repository={repository} id={selected.id} status={selected.status} />
      </section>
    </> : !error && <p className="panel-note" role="status">{loaded ? 'No commands to show.' : 'Loading command history…'}</p>}
  </section>;
}
