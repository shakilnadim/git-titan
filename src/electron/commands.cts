import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import type { CommandEntry, CommandOutput } from '../shared.js';

const execFileAsync = promisify(execFile);
type CommandScope = { repository: string | null; pending?: Map<number, CommandEntry> };
const commandScope = new AsyncLocalStorage<CommandScope | undefined>();
// ponytail: keep the command history in memory for the current app session.
const history = new Map<string | null, Map<number, CommandEntry>>();
const outputs = new Map<number, CommandOutput>();
const clearedBefore = new Map<string | null, number>();
let nextId = 0;
let onCommand: (entry: CommandEntry) => void = () => {};

export function observeCommands(listener: typeof onCommand) {
  onCommand = listener;
}

export function commandHistory(repository: string | null) {
  return [...(history.get(repository)?.values() ?? [])];
}

export function commandOutput(repository: string | null, id: number) {
  if (history.get(repository)?.has(id)) return outputs.get(id);
}

export function clearCommandHistory(repository: string | null) {
  for (const id of history.get(repository)?.keys() ?? []) outputs.delete(id);
  history.delete(repository);
  clearedBefore.set(repository, nextId);
  return nextId;
}

function publish(entry: CommandEntry) {
  if (entry.id < (clearedBefore.get(entry.repository) ?? 0)) {
    outputs.delete(entry.id);
    return;
  }
  const entries = history.get(entry.repository) ?? new Map<number, CommandEntry>();
  entries.set(entry.id, entry);
  history.set(entry.repository, entries);
  onCommand(entry);
}

export function withCommandHistory<T>(repository: string | false, operation: () => T): T {
  return commandScope.run(repository === false ? undefined : { repository }, operation);
}

export async function recordRepositoryOpen<T extends { path: string }>(operation: () => Promise<T | null>) {
  const pending = new Map<number, CommandEntry>();
  const scope: CommandScope = { repository: null, pending };
  try {
    const opened = await commandScope.run(scope, operation);
    scope.repository = opened?.path ?? null;
    return opened;
  } finally {
    // The chosen folder can be a subdirectory or an alias of the repository root.
    scope.pending = undefined;
    for (const entry of pending.values()) publish({ ...entry, repository: scope.repository });
  }
}

export function exec(executable: string, args: string[], options: ExecFileOptions, encoding: 'utf8' | 'latin1' = 'utf8') {
  const child = execFileAsync(executable, args, { ...options, encoding });
  const scope = commandScope.getStore();
  if (!scope) return child;

  const entry: CommandEntry = {
    id: nextId++, repository: scope.repository,
    executable, args, cwd: options.cwd?.toString(), startedAt: Date.now(),
  };
  function record(update: CommandEntry) {
    if (scope?.pending) scope.pending.set(update.id, update);
    else publish(update);
  }
  record(entry);

  function finish(status: number | string, stdout = '', stderr = '') {
    outputs.set(entry.id, { stdout, stderr });
    record({ ...entry, repository: scope?.repository ?? null, status });
  }

  void child.then(
    ({ stdout, stderr }) => finish(0, stdout, stderr),
    (error: NodeJS.ErrnoException & { stdout?: string; stderr?: string; signal?: string }) =>
      finish(error.code ?? error.signal ?? 'Failed', error.stdout, error.stderr),
  );
  return child;
}
