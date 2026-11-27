import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile, ChangeGroup, Commit, CommitDetails, LocalChanges, Ref, Repository } from '../shared.js';

const exec = promisify(execFile);
const historyLimit = 300;

async function git(folder: string, args: string[], options: { onExitOne?: 'empty' | 'diff'; input?: string; timeout?: number } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  try {
    const gitProcess = exec('git', ['--no-pager', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', folder, ...args], {
      env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: options.timeout ?? 20_000,
    });
    const input = gitProcess.child.stdin;
    if (options.input !== undefined && input) {
      // The Git process reports the underlying failure if it exits before reading the message.
      input.on('error', () => {});
      input.end(options.input);
    }
    const { stdout } = await gitProcess;
    return stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (Number(failure.code) === 1 && options.onExitOne === 'empty') return '';
    // A no-index diff can return its patch along with a line-ending warning on stderr.
    if (Number(failure.code) === 1 && options.onExitOne === 'diff' && (failure.stdout || !failure.stderr?.trim())) {
      return failure.stdout ?? '';
    }
    if (failure.code === 'ENOENT') throw new Error('Install Git and make sure it is on your PATH.');
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Git output is too large to display.');
    if (failure.killed) throw new Error('Git timed out. Check the repository state before retrying.');
    throw new Error(failure.stderr?.trim() || failure.stdout?.trim() || 'Git could not complete the request.');
  }
}

export async function openRepository(folder: string): Promise<Repository> {
  const path = (await git(folder, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  const [head, branch, refsOutput] = await Promise.all([
    git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    git(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { onExitOne: 'empty' }),
    git(path, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)', 'refs/heads', 'refs/remotes', 'refs/tags']),
  ]);
  const refs: Ref[] = [];
  for (const row of refsOutput.trimEnd().split(/\r?\n/)) {
    if (!row) continue;
    const [name, id, peeled, symbolic] = row.split('\0');
    if (symbolic) continue;
    const [, scope, ...parts] = name.split('/');
    refs.push({ name: parts.join('/'), id: peeled || id, kind: scope === 'heads' ? 'branch' : scope === 'remotes' ? 'remote' : 'tag' });
  }

  // ponytail: load one bounded page. Older history can be added when browsing past it matters.
  const history = await git(path, [
    'log', '--all', '--topo-order', '--no-show-signature', '--no-notes', '--no-decorate', '--encoding=UTF-8', '-z', `--max-count=${historyLimit + 1}`,
    '--format=%H%x00%P%x00%an%x00%aI%x00%s', ...(head ? [head.trim()] : []), '--',
  ]);
  const fields = history.split('\0');
  const commits: Commit[] = [];
  for (let index = 0; index + 4 < fields.length; index += 5) {
    const [id, parents, author, date, subject] = fields.slice(index, index + 5);
    commits.push({ id, parents: parents ? parents.split(' ') : [], author, date, subject });
  }
  return { path, name: basename(path), head: head.trim(), branch: branch.trim(), commits: commits.slice(0, historyLimit), refs, hasOlderCommits: commits.length > historyLimit };
}

function comparison(commit: Commit) {
  return commit.parents.length ? [commit.parents[0], commit.id] : ['--root', commit.id];
}

export async function getDetails(path: string, commit: Commit): Promise<CommitDetails> {
  const [message, output] = await Promise.all([
    git(path, ['show', '-s', '--no-show-signature', '--no-notes', '--encoding=UTF-8', '--format=%B', commit.id, '--']),
    git(path, ['diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '-M', ...comparison(commit), '--']),
  ]);
  const fields = output.split('\0');
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++][0];
    const path = fields[index++];
    if (status === 'R' || status === 'C') files.push({ status, previousPath: path, path: fields[index++] });
    else files.push({ status, path });
  }
  return { message: message.trimEnd(), files };
}

export function getDiff(path: string, commit: Commit, file: ChangedFile) {
  return git(path, [
    'diff-tree', '-r', '--no-commit-id', '-p', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short',
    ...comparison(commit), '--', ...(file.previousPath ? [file.previousPath] : []), file.path,
  ]);
}

export async function getLocalChanges(path: string): Promise<LocalChanges> {
  const output = await git(path, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none', '--renames']);
  const records = output.split('\0');
  const changes: LocalChanges = { staged: [], unstaged: [] };

  for (let index = 0; index < records.length - 1; index++) {
    const record = records[index];
    const kind = record[0];
    if (kind === '?') {
      changes.unstaged.push({ status: '?', path: record.slice(2) });
      continue;
    }
    if (kind === 'u') {
      changes.unstaged.push({ status: 'U', path: record.replace(/^(?:[^ ]+ ){10}/, '') });
      continue;
    }
    if (kind !== '1' && kind !== '2') continue;

    const path = record.replace(kind === '2' ? /^(?:[^ ]+ ){9}/ : /^(?:[^ ]+ ){8}/, '');
    const original = kind === '2' ? records[++index] : undefined;
    const [staged, unstaged] = record.slice(2, 4);
    if (staged !== '.') changes.staged.push({ status: staged, path, previousPath: staged === 'R' || staged === 'C' ? original : undefined });
    if (unstaged !== '.') changes.unstaged.push({ status: unstaged, path, previousPath: unstaged === 'R' || unstaged === 'C' ? original : undefined });
  }
  return changes;
}

export async function getLocalDiff(path: string, group: ChangeGroup, filePath: string) {
  const file = await findLocalFile(path, group, filePath);
  const options = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  if (file.status === '?') return git(path, [...options, '--no-index', '--', '/dev/null', `./${file.path}`], { onExitOne: 'diff' });
  return git(path, [
    ...options, '--submodule=short', '--ignore-submodules=none', '-M', ...(group === 'staged' ? ['--cached'] : []),
    '--', ...(file.previousPath ? [file.previousPath] : []), file.path,
  ]);
}

async function findLocalFile(path: string, group: ChangeGroup, filePath: string) {
  const changes = await getLocalChanges(path);
  const file = changes[group].find((change) => change.path === filePath);
  if (!file) throw new Error('This file has changed since the list was loaded. Refresh Local Changes.');
  return file;
}

export async function setStaged(path: string, group: ChangeGroup, filePath: string) {
  const file = await findLocalFile(path, group, filePath);
  const paths = stagingPaths(file);
  // A path-limited reset works on an unborn branch and changes only the index.
  const command = group === 'staged' ? ['reset', '--quiet'] : ['add', file.status === 'D' ? '--update' : '--all'];
  await git(path, [...command, '--', ...paths], { timeout: 120_000 });
}

function stagingPaths(file: ChangedFile) {
  return file.status === 'R' && file.previousPath ? [file.previousPath, file.path] : [file.path];
}

export async function stageAll(path: string) {
  await git(path, ['add', '--all'], { timeout: 120_000 });
}

export async function unstageAll(path: string) {
  const { staged } = await getLocalChanges(path);
  if (staged.length === 0) return;
  const paths = staged.flatMap(stagingPaths);
  await git(path, ['reset', '--quiet', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    input: `${paths.join('\0')}\0`, timeout: 120_000,
  });
}

export async function createCommit(path: string, message: string) {
  if (typeof message !== 'string' || !message.trim() || message.includes('\0')) throw new Error('Enter a valid commit message.');
  await git(path, ['commit', '--file=-'], { input: message.trim(), timeout: 120_000 });
}
