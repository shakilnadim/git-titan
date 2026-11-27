import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFile, ChangeGroup, Commit, CommitDetails, LocalChanges, Ref, RemoteAction, Repository, StashAction, StashDetails, StashEntry, StashGroup, StashUpdate } from '../shared.js';

const exec = promisify(execFile);
const historyLimit = 300;

async function git(folder: string, args: string[], options: {
  onExitOne?: 'empty' | 'diff'; input?: string; timeout?: number; network?: boolean; literalPathspecs?: boolean;
} = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) || (options.network && /^GIT_(?:ASKPASS|SSH|SSH_COMMAND|SSH_VARIANT)$/i.test(key)),
  ));
  if (options.network) env.GIT_TERMINAL_PROMPT = '0';
  try {
    const pathspecFlags = options.literalPathspecs === false ? [] : ['--literal-pathspecs'];
    const gitProcess = exec('git', ['--no-pager', '--no-optional-locks', ...pathspecFlags, '-c', 'core.fsmonitor=false', '-C', folder, ...args], {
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

async function currentBranch(path: string) {
  const ref = (await git(path, ['symbolic-ref', '--quiet', 'HEAD'], { onExitOne: 'empty' })).trim();
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
}

async function remoteSettings(path: string, branch: string): Promise<Pick<Repository, 'remotes' | 'upstream'>> {
  const [remoteList, remote, merge] = await Promise.all([
    git(path, ['remote']),
    branch ? git(path, ['config', '--get', `branch.${branch}.remote`], { onExitOne: 'empty' }) : '',
    branch ? git(path, ['config', '--get-all', `branch.${branch}.merge`], { onExitOne: 'empty' }) : '',
  ]);
  const remotes = remoteList.split(/\r?\n/).filter(Boolean);
  const [ref, ...additional] = merge.trimEnd().split(/\r?\n/);
  const remoteName = remote.trimEnd();
  const upstream = remotes.includes(remoteName) && ref.startsWith('refs/heads/') && additional.length === 0
    ? { remote: remoteName, ref } : undefined;
  return { remotes, upstream };
}

export async function openRepository(folder: string): Promise<Repository> {
  const path = (await git(folder, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  const [head, branch, refsOutput] = await Promise.all([
    git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    currentBranch(path),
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
  const [history, remote] = await Promise.all([git(path, [
    'log', '--exclude=refs/stash', '--all', '--topo-order', '--no-show-signature', '--no-notes', '--no-decorate', '--encoding=UTF-8', '-z', `--max-count=${historyLimit + 1}`,
    '--format=%H%x00%P%x00%an%x00%aI%x00%s', ...(head ? [head.trim()] : []), '--',
  ]), remoteSettings(path, branch)]);
  const fields = history.split('\0');
  const commits: Commit[] = [];
  for (let index = 0; index + 4 < fields.length; index += 5) {
    const [id, parents, author, date, subject] = fields.slice(index, index + 5);
    commits.push({ id, parents: parents ? parents.split(' ') : [], author, date, subject });
  }
  return { path, name: basename(path), head: head.trim(), branch, commits: commits.slice(0, historyLimit), refs, ...remote, hasOlderCommits: commits.length > historyLimit };
}

function comparison(commit: Commit) {
  return commit.parents.length ? [commit.parents[0], commit.id] : ['--root', commit.id];
}

export async function getDetails(path: string, commit: Commit): Promise<CommitDetails> {
  const [message, files] = await Promise.all([
    git(path, ['show', '-s', '--no-show-signature', '--no-notes', '--encoding=UTF-8', '--format=%B', commit.id, '--']),
    diffFiles(path, comparison(commit)),
  ]);
  return { message: message.trimEnd(), files };
}

async function diffFiles(path: string, revisions: string[]) {
  const output = await git(path, ['diff-tree', '-r', '--no-commit-id', '--name-status', '-z', '-M', ...revisions, '--']);
  const fields = output.split('\0');
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++][0];
    const path = fields[index++];
    if (status === 'R' || status === 'C') files.push({ status, previousPath: path, path: fields[index++] });
    else files.push({ status, path });
  }
  return files;
}

export function getDiff(path: string, commit: Commit, file: ChangedFile) {
  return filePatch(path, comparison(commit), file);
}

function filePatch(path: string, revisions: string[], file: ChangedFile) {
  return git(path, [
    'diff-tree', '-r', '--no-commit-id', '-p', '-M', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short',
    ...revisions, '--', ...(file.previousPath ? [file.previousPath] : []), file.path,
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

export function stagedPatch(path: string) {
  return git(path, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--']);
}

async function validateBranchName(path: string, branch: string) {
  if (typeof branch !== 'string' || !branch || branch.includes('\0')) throw new Error('Enter a valid branch name.');
  const validated = await git(path, ['check-ref-format', '--branch', branch]);
  if (validated.replace(/\r?\n$/, '') !== branch) throw new Error('Enter a branch name.');
}

export async function switchBranch(path: string, branch: string, create: boolean) {
  await validateBranchName(path, branch);
  await git(path, ['switch', '--no-guess', '--no-overwrite-ignore', ...(create ? ['-c', branch] : ['--', branch])], { timeout: 120_000 });
}

export async function renameBranch(path: string, branch: string, newName: string) {
  await validateBranchName(path, newName);
  await git(path, ['branch', '--move', '--', branch, newName], { timeout: 120_000 });
}

export async function syncBranch(path: string, action: RemoteAction, expectedBranch: string, chosenRemote?: string) {
  const branch = await currentBranch(path);
  if (!branch) throw new Error('Check out a local branch before pushing or pulling.');
  if (branch !== expectedBranch) throw new Error('The checked-out branch has changed. Check the current branch and try again.');
  const { remotes, upstream } = await remoteSettings(path, branch);
  const network = { network: true, timeout: 120_000 };

  if (action === 'pull') {
    if (!upstream) throw new Error('This branch needs an upstream before it can be pulled.');
    await git(path, ['pull', '--ff-only', '--no-rebase', '--no-autostash', '--', upstream.remote, upstream.ref], network);
    return;
  }

  const source = `refs/heads/${branch}`;
  const remote = upstream?.remote ?? chosenRemote;
  if (!remote || !remotes.includes(remote)) throw new Error('Choose a configured Git remote before pushing.');
  if (chosenRemote && upstream && chosenRemote !== upstream.remote) throw new Error('The upstream changed. Check the destination and try again.');
  if (!(await git(path, ['rev-parse', '--verify', '--quiet', source], { onExitOne: 'empty' }))) {
    throw new Error('Create a commit on this branch before pushing.');
  }
  await git(path, [
    'push', '--no-force', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
    ...(upstream ? [] : ['--set-upstream']), '--', remote, `${source}:${upstream?.ref ?? source}`,
  ], network);
}

export async function getStashes(path: string): Promise<StashEntry[]> {
  const output = await git(path, ['stash', 'list', '--no-notes', '--no-show-signature', '--encoding=UTF-8', '-z', '--format=%H%x00%gs']);
  const fields = output.split('\0');
  const entries: StashEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    entries.push({ selector: `stash@{${entries.length}}`, id: fields[index], summary: fields[index + 1] });
  }
  return entries;
}

async function stashRevisions(path: string, id: string) {
  const entry = (await getStashes(path)).find((stash) => stash.id === id);
  if (!entry) throw new Error('This stash is no longer in the repository list.');
  const parents = await git(path, ['show', '-s', '--no-show-signature', '--no-notes', '--format=%P', entry.id, '--']);
  const [base, index, untracked] = parents.trim().split(' ');
  if (!base || !index) throw new Error('This stash is missing its base or index snapshot.');
  return { staged: [base, index], unstaged: [index, entry.id], untracked: untracked ? ['--root', untracked] : undefined };
}

export async function getStashDetails(path: string, id: string): Promise<StashDetails> {
  const ranges = await stashRevisions(path, id);
  const [staged, unstaged, untracked] = await Promise.all([
    diffFiles(path, ranges.staged), diffFiles(path, ranges.unstaged), ranges.untracked ? diffFiles(path, ranges.untracked) : [],
  ]);
  return { staged, unstaged, untracked };
}

export async function getStashDiff(path: string, id: string, group: StashGroup, index: number) {
  const revisions = (await stashRevisions(path, id))[group];
  const file = revisions && Number.isInteger(index) ? (await diffFiles(path, revisions))[index] : undefined;
  if (!revisions || !file) throw new Error('The file is outside the selected stash.');
  return filePatch(path, revisions, file);
}

export async function updateStashes(path: string, action: StashAction): Promise<StashUpdate> {
  const before = await getStashes(path);
  // Stash uses Git's :/ pathspec internally to clean up saved untracked files.
  const options = { timeout: 120_000, literalPathspecs: false };
  let error: string | undefined;
  try {
    if (action.kind === 'save') {
      if (typeof action.message !== 'string' || action.message.includes('\0') || typeof action.includeUntracked !== 'boolean') {
        throw new Error('Invalid stash options.');
      }
      const message = action.message.trim();
      await git(path, ['stash', 'push', ...(action.includeUntracked ? ['--include-untracked'] : []), ...(message ? ['--message', message] : [])], options);
    } else {
      const entry = before.find(({ selector, id }) => selector === action.selector && id === action.id);
      if (!entry) throw new Error('The stash list has changed. Select the stash again.');
      await git(path, ['stash', action.kind, '--index', '--', action.kind === 'apply' ? entry.id : entry.selector], options);
    }
  } catch (reason) {
    error = reason instanceof Error ? reason.message : String(reason);
  }

  const stashes = await getStashes(path);
  if (error) return { stashes, error };
  if (action.kind === 'apply') return { stashes, feedback: 'Stash applied.' };
  if (action.kind === 'pop') return { stashes, feedback: 'Stash popped.' };
  const saved = before.length !== stashes.length || before[0]?.id !== stashes[0]?.id;
  return { stashes, feedback: saved ? 'Changes stashed.' : 'No changes to stash.' };
}
