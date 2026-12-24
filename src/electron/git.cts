import { constants } from 'node:fs';
import { appendFile, chmod, lstat, mkdtemp, open, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { scanConflictBlocks } from '../conflicts.js';
import { invertHunk, keepSelectedHunkChanges, locateWholeFileHunks, parseTextHunks } from '../diff-hunks.js';
import { exec, withCommandHistory } from './commands.cjs';
import { windowsWslPath, wslCommand, wslLocation } from './wsl.cjs';
import type { ChangedFile, ChangeGroup, Commit, CommitDetails, CommitOperation, ConflictDetails, ConflictResolution, DiscardAllTarget, DiscardFileTarget, DiscardHunkTarget, FileDiff, FileHistoryEntry, LocalChanges, LocalLineStats, PendingCommitOperation, PullRequestSource, Ref, RemoteAction, RemoteBranchTarget, Repository, ResetMode, StashAction, StashDetails, StashEntry, StashGroup, StashUpdate } from '../shared.js';

const historyLimit = 300;
const squashSourceTrailer = 'Git-Titan-Squash-Source';
const squashSourceIdTrailer = 'Git-Titan-Squash-Source-Commit';
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const commitFormat = `--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%(trailers:key=${squashSourceTrailer},valueonly,separator=%x1f)%x00%(trailers:key=${squashSourceIdTrailer},valueonly,separator=%x1f)`;
const logOptions = ['--no-show-signature', '--no-notes', '--no-decorate', '--encoding=UTF-8', '-z', commitFormat];

async function git(folder: string, args: string[], options: {
  onExitOne?: 'empty' | 'diff' | 'missing'; input?: string | Buffer; timeout?: number; network?: boolean; literalPathspecs?: boolean;
  locale?: 'C'; encoding?: 'latin1'; background?: boolean;
} = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) || (options.network && /^GIT_(?:ASKPASS|SSH|SSH_COMMAND|SSH_VARIANT)$/i.test(key)),
  ));
  if (options.network) env.GIT_TERMINAL_PROMPT = '0';
  if (options.background) {
    env.GIT_ASKPASS = '';
    env.SSH_ASKPASS_REQUIRE = 'never';
    env.GCM_INTERACTIVE = 'Never';
  }
  if (options.locale) env.LC_ALL = options.locale;
  const wsl = wslLocation(folder);
  try {
    const pathspecFlags = options.literalPathspecs === false ? [] : ['--literal-pathspecs'];
    const gitArgs = ['--no-pager', '--no-optional-locks', ...pathspecFlags, '-c', 'core.fsmonitor=false', '-C', wsl?.path ?? folder, ...args];
    const command = wsl ? wslCommand(wsl.distro, ['env', 'GIT_TERMINAL_PROMPT=0',
      ...(options.background ? ['GIT_ASKPASS=', 'SSH_ASKPASS_REQUIRE=never', 'GCM_INTERACTIVE=Never'] : []),
      ...(options.locale ? [`LC_ALL=${options.locale}`] : []), 'git', ...gitArgs]) : gitArgs;
    const gitProcess = exec(wsl ? 'wsl.exe' : 'git', command, {
      env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: options.timeout ?? 20_000,
    }, options.encoding);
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
    if (wsl && (failure.code === 'ENOENT' || Number(failure.code) === 127)) {
      throw new Error(`Make sure WSL is available and Git is installed in ${wsl.distro}.`);
    }
    if (Number(failure.code) === 1 && options.onExitOne === 'empty') return '';
    if (Number(failure.code) === 1 && options.onExitOne === 'missing') return 'missing';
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

async function repositoryRoot(folder: string) {
  // English messages, so openOrInitRepository can tell a folder outside any repository from other failures.
  const root = (await git(folder, ['rev-parse', '--show-toplevel'], { locale: 'C' })).replace(/\r?\n$/, '');
  const wsl = wslLocation(folder);
  return wsl ? windowsWslPath(wsl.distro, root) : root;
}

async function repositoryState(path: string) {
  const [head, branch, refsOutput] = await Promise.all([
    git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    currentBranch(path),
    git(path, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(upstream)%00%(upstream:track,nobracket)', 'refs/heads', 'refs/remotes', 'refs/tags']),
  ]);
  const refs: Ref[] = [];
  for (const row of refsOutput.trimEnd().split(/\r?\n/)) {
    if (!row) continue;
    const [name, id, peeled, symbolic, upstream, track] = row.split('\0');
    if (symbolic) continue;
    const [, scope, ...parts] = name.split('/');
    const ref: Ref = { name: parts.join('/'), id: peeled || id, kind: scope === 'heads' ? 'branch' : scope === 'remotes' ? 'remote' : 'tag' };
    if (ref.kind === 'branch' && upstream) {
      ref.tracking = track === 'gone' ? 'gone' : {
        ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
        behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      };
    }
    refs.push(ref);
  }

  return { head: head.trim(), branch, refs, ...await remoteSettings(path, branch) };
}

function parseCommits(history: string) {
  const fields = history.split('\0');
  const commits: Commit[] = [];
  for (let index = 0; index + 7 < fields.length; index += 8) {
    const [id, parents, author, email, date, subject, trailer, sourceId] = fields.slice(index, index + 8);
    const parentIds = parents ? parents.split(' ') : [];
    const source = trailer.trim();
    const squashSource = parentIds.length === 1 && /^[^\s\x00-\x1f\x7f]+$/.test(source) ? source : undefined;
    commits.push({ id, parents: parentIds, author, email, date, subject, squashSource,
      squashSourceId: squashSource && objectId.test(sourceId.trim()) ? sourceId.trim() : undefined });
  }
  return commits;
}

async function loadHistory(path: string, state: Awaited<ReturnType<typeof repositoryState>>): Promise<Repository> {
  // ponytail: load one bounded page. Search can find commits beyond it.
  const commits = parseCommits(await git(path, [
    'log', '--branches', '--remotes', '--tags', '--author-date-order', ...logOptions, `--max-count=${historyLimit + 1}`,
    ...(state.head ? [state.head] : []), '--',
  ]));
  return { path, name: basename(path), wslDistro: wslLocation(path)?.distro, ...state, commits: commits.slice(0, historyLimit), hasOlderCommits: commits.length > historyLimit };
}

export async function getBranchHistory(path: string, kind: 'branch' | 'remote', name: string) {
  // ponytail: same bounded page as the full history, but walking only the soloed branch.
  const commits = parseCommits(await git(path, [
    'log', '--author-date-order', ...logOptions, `--max-count=${historyLimit + 1}`,
    `refs/${kind === 'branch' ? 'heads' : 'remotes'}/${name}`, '--',
  ]));
  return { commits: commits.slice(0, historyLimit), hasOlderCommits: commits.length > historyLimit };
}

export async function findCommitsBySha(path: string, query: string) {
  if (!/^[0-9a-f]{4,64}$/i.test(query)) throw new Error('Enter at least 4 hexadecimal characters from a commit SHA.');
  const objects = await git(path, ['rev-parse', `--disambiguate=${query.toLowerCase()}`]);
  if (!objects) return [];
  const types = await git(path, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: objects });
  const commits = types.split(/\r?\n/).flatMap((row) => {
    const [id, type] = row.split(' ');
    return type === 'commit' && objectId.test(id) ? [id] : [];
  });
  if (!commits.length) return [];
  return parseCommits(await git(path, ['log', '--no-walk', ...logOptions, ...commits.slice(0, 100), '--']))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

export async function findCommitsByMessage(repo: Repository, query: string) {
  if (!query.trim() || query.includes('\0')) throw new Error('Enter a commit message to search for.');
  return parseCommits(await git(repo.path, [
    'log', '--branches', '--remotes', '--tags', '--author-date-order', ...logOptions, '--max-count=100', '--fixed-strings', '--regexp-ignore-case',
    `--grep=${query}`, ...(repo.head ? [repo.head] : []), '--',
  ]));
}

export async function getTrackedFiles(path: string) {
  const files = await git(path, ['ls-files', '--cached', '-z']);
  return [...new Set(files.split('\0').filter(Boolean))];
}

export async function getFileHistory(repo: Repository, file: string, start = repo.head): Promise<FileHistoryEntry[]> {
  const relativePath = file.replace(/^\.\//, '');
  if (!relativePath || relativePath.includes('\0') || posix.isAbsolute(relativePath) ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Enter a file path relative to this repository.');
  }
  if (!start) return [];
  const output = await git(repo.path, [
    'log', '--follow', '--diff-merges=first-parent', '--name-status', '--no-show-signature', '--no-notes', '--no-decorate', '--encoding=UTF-8',
    '-z', '--format=%x00%H%x00%P%x00%an%x00%ae%x00%aI%x00%s', start, '--', relativePath,
  ]);
  const fields = output.split('\0');
  const entries: FileHistoryEntry[] = [];
  for (let index = 0; index + 8 < fields.length;) {
    const [marker, id, parents, author, email, date, subject, rawStatus, firstPath] = fields.slice(index, index + 9);
    const status = rawStatus.trim()[0];
    const renamed = status === 'R' || status === 'C';
    const path = renamed ? fields[index + 9] : firstPath;
    if (marker !== '' || !objectId.test(id) || !status || !path) throw new Error('Could not read the file history.');
    entries.push({
      commit: { id, parents: parents ? parents.split(' ') : [], author, email, date, subject },
      file: { status, path, previousPath: renamed ? firstPath : undefined },
    });
    index += renamed ? 10 : 9;
  }
  return entries;
}

export async function openRepository(folder: string): Promise<Repository> {
  const path = await repositoryRoot(folder);
  return loadHistory(path, await repositoryState(path));
}

// Opens the repository holding folder. A folder outside any repository becomes a new, empty one.
export async function openOrInitRepository(folder: string): Promise<{ repo: Repository; initialized: boolean }> {
  try {
    return { repo: await openRepository(folder), initialized: false };
  } catch (reason) {
    // Only a folder with no repository above it; a broken .git file reports "not a git repository: <path>".
    if (!(reason instanceof Error && /not a git repository \(or any (?:of the )?parent/i.test(reason.message))) throw reason;
  }
  await git(folder, ['init', '--quiet'], { locale: 'C' });
  return { repo: await openRepository(folder), initialized: true };
}

export async function refreshRepository(repo: Repository): Promise<Repository | undefined> {
  const { path, head, branch, refs, remotes, upstream } = repo;
  const state = await repositoryState(path);
  if (isDeepStrictEqual(state, { head, branch, refs, remotes, upstream })) return;
  if (await repositoryRoot(path) !== path) throw new Error('The repository root has changed.');
  return loadHistory(path, state);
}

export async function fetchRemoteBranches(repo: Repository, manual = false): Promise<string[]> {
  const { path, refs } = repo;
  const remotes = manual ? (await git(path, ['remote'])).split(/\r?\n/).filter(Boolean) : repo.remotes;
  const results = await Promise.allSettled(remotes.map(async (remote) => {
    const [configured, skip] = await Promise.all([
      git(path, ['config', '--get-all', `remote.${remote}.fetch`], { onExitOne: 'empty' }),
      git(path, ['config', '--type=bool', '--get', `remote.${remote}.skipFetchAll`], { onExitOne: 'empty' }),
    ]);
    if (skip.trim() === 'true') return;
    const refspecs = configured.trimEnd().split(/\r?\n/);
    const exclusions = refspecs.filter((spec) => spec.startsWith('^'));
    const branches = refspecs.flatMap((spec) => {
      const [source, destination] = spec.replace(/^\+/, '').split(':');
      if (!source.startsWith('refs/heads/') || !destination?.startsWith('refs/remotes/')) return [];
      if (!source.includes('*') && exclusions.some((excluded) => matchRefPattern(excluded.slice(1), source) !== undefined)) return [];
      return [{ spec, source, destination }];
    });
    const network = { network: true, background: !manual, timeout: manual ? 120_000 : 15_000 };
    const noninteractive = manual ? [] : ['-c', 'credential.interactive=false', '-c', 'core.askPass='];
    const fetchOptions = [
      ...noninteractive, 'fetch', '--no-prune-tags', '--no-tags', '--no-write-fetch-head',
      '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-commit-graph', '--refmap=',
    ];
    const exact = branches.filter(({ source }) => !source.includes('*'));
    // Git fails the entire fetch if an explicitly named remote branch no longer exists.
    const advertised = exact.length ? await git(path, [
      ...noninteractive, 'ls-remote', '--heads', '--', remote, ...exact.map(({ source }) => source),
    ], network) : '';
    const existing = new Set(advertised.trimEnd().split(/\r?\n/).map((line) => line.split('\t')[1]));
    const missing = exact.filter(({ source }) => !existing.has(source));
    const active = branches.filter((mapping) => !missing.includes(mapping));
    // Honor configured branch mappings without fetching or pruning local branches and tags.
    if (active.length) await git(path, [
      ...fetchOptions, '--atomic', '--prune', '--', remote,
      ...active.map(({ spec }) => spec), ...exclusions,
    ], network);
    for (const { destination } of missing) {
      if (active.some((mapping) => matchRefPattern(mapping.destination, destination) !== undefined)) continue;
      const previous = refs.find((ref) => ref.kind === 'remote' && `refs/remotes/${ref.name}` === destination);
      if (previous) await git(path, ['update-ref', '--no-deref', '-d', destination, previous.id]);
    }
    // Fetch tags separately so a conflicting local tag cannot block branch updates or pruning.
    await git(path, [
      ...fetchOptions, '--no-prune', '--', remote, 'refs/tags/*:refs/tags/*', ...exclusions,
    ], network);
  }));
  return results.flatMap((result, index) => result.status === 'rejected'
    ? [`${remotes[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`]
    : []);
}

async function githubRemoteSlug(folder: string, remoteUrl: string) {
  const address = remoteUrl.replace(/\.git$/i, '');
  const url = /^(https?|ssh):\/\/(?:(?<user>[^/@]+)@)?(?<host>[\w.-]+)(?::(?<port>\d+))?\/(?<slug>[\w.-]+\/[\w.-]+)$/i.exec(address);
  const scp = /^(?:(?<user>[\w.-]+)@)?(?<host>[\w.-]+):\/?(?<slug>[\w.-]+\/[\w.-]+)$/i.exec(address);
  const remote = url?.groups ?? scp?.groups;
  if (!remote) return;
  const isGitHub = (host: string) => ['github.com', 'ssh.github.com'].includes(host.toLowerCase());
  if (isGitHub(remote.host)) return remote.slug.toLowerCase();
  if (!scp && url?.[1]?.toLowerCase() !== 'ssh') return;

  const destination = remote.user ? `${remote.user}@${remote.host}` : remote.host;
  const args = ['-G', '-T', ...(remote.port ? ['-p', remote.port] : []), '--', destination];
  const wsl = wslLocation(folder);
  try {
    const { stdout } = await exec(wsl ? 'wsl.exe' : 'ssh', wsl ? wslCommand(wsl.distro, ['ssh', ...args]) : args, {
      windowsHide: true, timeout: 5_000, maxBuffer: 256 * 1024,
    });
    const host = /^hostname\s+(\S+)/im.exec(stdout)?.[1];
    if (host && isGitHub(host)) return remote.slug.toLowerCase();
  } catch {
    // A remote that cannot be resolved still works for Git operations.
  }
}

// The owner/name of each GitHub repository the remotes point to.
export async function githubSlugs(repo: Pick<Repository, 'path' | 'remotes'>) {
  const slugs = new Set<string>();
  for (const remote of repo.remotes) {
    const url = (await git(repo.path, ['remote', 'get-url', '--', remote])).trim();
    const slug = await githubRemoteSlug(repo.path, url);
    if (slug) slugs.add(slug);
  }
  return slugs;
}

export async function getPullRequestSources(repo: Repository): Promise<PullRequestSource[]> {
  const slugs = await githubSlugs(repo);
  if (!slugs.size) throw new Error('Configure a GitHub remote to load pull request sources.');
  const candidates = new Set(repo.commits.filter(({ parents }) => parents.length === 1).map(({ id }) => id));
  const matches = new Map<string, PullRequestSource[]>();
  try {
    const requests = await Promise.all([...slugs].map(async (slug) => {
      const { stdout } = await exec('gh', ['pr', 'list', '--repo', `github.com/${slug}`, '--state', 'merged', '--limit', '100',
        '--json', 'number,headRefName,headRefOid,mergeCommit'], {
        windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
      return { slug, pulls: JSON.parse(stdout) as { number: number; headRefName: string; headRefOid: string; mergeCommit?: { oid: string } }[] };
    }));
    for (const { slug, pulls } of requests) {
      for (const pull of pulls) {
        const id = pull.mergeCommit?.oid;
        if (!id || !candidates.has(id) || !pull.headRefName) continue;
        const list = matches.get(id) ?? [];
        list.push({ commitId: id, sourceCommitId: objectId.test(pull.headRefOid) ? pull.headRefOid : undefined,
          branch: pull.headRefName, number: pull.number, repository: slug });
        matches.set(id, list);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Install GitHub CLI to load pull request sources.');
    throw new Error('Could not load pull request sources. Check that GitHub CLI is signed in and can read the configured repositories.');
  }
  return [...matches.values()].filter((list) => list.length === 1).map(([source]) => source);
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

export function getDiff(path: string, commit: Commit, file: ChangedFile, wholeFile?: boolean) {
  return filePatch(path, comparison(commit), file, wholeFile);
}

function patchOptions(wholeFile?: boolean) {
  // Git can emit overlapping hunks when the context size is the maximum signed integer.
  return ['--no-color', '--no-ext-diff', '--no-textconv', ...(wholeFile === true ? ['--unified=1000000000'] : [])];
}

async function addUnchangedContent(path: string, patch: string, blob: string) {
  // Git emits no hunks for a pure rename or mode change, even with full context.
  if (!/^(?:similarity index 100%|old mode )/m.test(patch) || /^@@ |^Binary files /m.test(patch)) return patch;
  const type = await git(path, ['cat-file', '-t', blob]).catch(() => undefined);
  if (type?.trim() !== 'blob') return patch;
  const text = await git(path, ['cat-file', 'blob', blob]);
  if (!text || /[\0\uFFFD]/.test(text)) return patch;
  const lines = text.replace(/\n$/, '').split('\n');
  return patch + `@@ -1,${lines.length} +1,${lines.length} @@\n ${lines.join('\n ')}\n`
    + (text.endsWith('\n') ? '' : '\\ No newline at end of file\n');
}

const imageLimit = 8 * 1024 * 1024;
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'], ['.ico', 'image/x-icon'], ['.svg', 'image/svg+xml'],
]);

async function imageSource(file: string, read: () => Promise<Buffer | undefined>) {
  const type = imageTypes.get(extname(file).toLowerCase());
  if (!type) return;
  const bytes = await read().catch(() => undefined);
  if (bytes?.length) return `data:${type};base64,${bytes.toString('base64')}`;
}

function snapshotImage(path: string, file: string, revision: string) {
  return imageSource(file, () => withCommandHistory(false, async () => {
    const contents = await git(path, ['cat-file', 'blob', `${revision}:${file}`], { encoding: 'latin1' });
    return Buffer.from(contents, 'latin1');
  }));
}

function workingImage(path: string, file: string) {
  return imageSource(file, async () => {
    const target = await safeWorktreeFile(path, file);
    if (!target) return;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > imageLimit) return;
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      return bytes;
    } finally {
      await handle.close();
    }
  });
}

async function filePatch(path: string, revisions: string[], file: ChangedFile, wholeFile?: boolean): Promise<FileDiff> {
  const [base, revision] = revisions;
  const [before, after] = await Promise.all([
    base !== '--root' && file.status !== 'A' ? snapshotImage(path, file.previousPath ?? file.path, base) : undefined,
    file.status !== 'D' ? snapshotImage(path, file.path, revision) : undefined,
  ]);
  if (before || after) return { before, after };
  const patch = await git(path, [
    'diff-tree', '-r', '--no-commit-id', '-p', '-M', ...patchOptions(wholeFile), '--submodule=short',
    ...revisions, '--', ...(file.previousPath ? [file.previousPath] : []), file.path,
  ]);
  return wholeFile === true ? addUnchangedContent(path, patch, `${revisions.at(-1)}:${file.path}`) : patch;
}

async function currentMergeHead(path: string) {
  return (await git(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { onExitOne: 'empty' })).trim();
}

async function hasGitState(path: string, names: string[]) {
  const gitDir = (await git(path, ['rev-parse', '--absolute-git-dir'])).replace(/\r?\n$/, '');
  const wsl = wslLocation(path);
  const directory = wsl ? windowsWslPath(wsl.distro, gitDir) : gitDir;
  const entries = await Promise.all(names.map((name) => lstat(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  })));
  return entries.some(Boolean);
}

async function getCommitOperation(path: string): Promise<PendingCommitOperation | undefined> {
  const [pick, revert] = await Promise.all(['CHERRY_PICK_HEAD', 'REVERT_HEAD'].map(async (ref) => {
    if (await git(path, ['show-ref', '--verify', '--quiet', ref], { onExitOne: 'missing' }) === 'missing') return '';
    return (await git(path, ['show-ref', '--verify', '--hash', ref])).trim();
  }));
  // Rebase can also set CHERRY_PICK_HEAD and has its own continuation and abort commands.
  if ((!pick && !revert) || await hasGitState(path, ['rebase-merge', 'rebase-apply'])) return;
  return revert ? { operation: 'revert', id: revert } : { operation: 'cherry-pick', id: pick };
}

async function squashMessage(path: string) {
  const gitPath = (await git(path, ['rev-parse', '--path-format=absolute', '--git-path', 'SQUASH_MSG'])).replace(/\r?\n$/, '');
  const wsl = wslLocation(path);
  const file = wsl ? windowsWslPath(wsl.distro, gitPath) : gitPath;
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const lines = text?.trimEnd().split(/\r?\n/);
  const source = lines?.at(-1)?.match(/^Git-Titan-Squash-Source: ([^\s]+)$/)?.[1];
  const sourceId = lines?.at(-2)?.match(/^Git-Titan-Squash-Source-Commit: (\S+)$/)?.[1];
  return { file, text, source, sourceId: sourceId && objectId.test(sourceId) ? sourceId : undefined };
}

function squashTrailers(source: string, sourceId?: string) {
  const branch = `${squashSourceTrailer}: ${source}`;
  return sourceId ? `${squashSourceIdTrailer}: ${sourceId}\n${branch}` : branch;
}

export async function getLocalChanges(path: string): Promise<LocalChanges> {
  const [output, mergeHead, squash, commitOperation] = await Promise.all([
    git(path, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none', '--renames']),
    currentMergeHead(path),
    squashMessage(path),
    getCommitOperation(path),
  ]);
  const records = output.split('\0');
  const changes: LocalChanges = { staged: [], unstaged: [], mergeHead: mergeHead || undefined, squashSource: mergeHead ? undefined : squash.source, commitOperation };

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

export async function getLocalDiff(path: string, group: ChangeGroup, filePath: string, wholeFile?: boolean): Promise<FileDiff> {
  const file = await findLocalFile(path, group, filePath);
  const staged = group === 'staged';
  const [before, after] = await Promise.all([
    file.status !== 'A' && file.status !== '?' ? snapshotImage(path, file.previousPath ?? file.path, staged ? 'HEAD' : ':0') : undefined,
    file.status === 'D' ? undefined : staged ? snapshotImage(path, file.path, ':0') : workingImage(path, file.path),
  ]);
  if (before || after) return { before, after };
  const [patch, changes] = await Promise.all([
    localTextPatch(path, file, staged, wholeFile),
    wholeFile === true && file.status === 'M' ? localTextPatch(path, file, staged) : undefined,
  ]);
  if (wholeFile !== true) return patch;
  const indexPath = group === 'unstaged' ? file.previousPath ?? file.path : file.path;
  const text = await addUnchangedContent(path, patch, `:0:${indexPath}`);
  return changes === undefined ? text : { text, hunks: locateWholeFileHunks(text, changes) };
}

function localTextPatch(path: string, file: ChangedFile, staged: boolean, wholeFile?: boolean) {
  const options = ['diff', ...patchOptions(wholeFile), '--src-prefix=a/', '--dst-prefix=b/'];
  if (file.status === '?') return git(path, [...options, '--no-index', '--', '/dev/null', `./${file.path}`], { onExitOne: 'diff' });
  return git(path, [
    ...options, '--submodule=short', '--ignore-submodules=none', '-M', ...(staged ? ['--cached'] : []),
    '--', ...(file.previousPath ? [file.previousPath] : []), file.path,
  ]);
}

function addNumstat(output: string, totals: LocalLineStats, conflicts: ReadonlySet<string>) {
  const records = output.split('\0');
  for (let index = 0; index < records.length; index++) {
    const entry = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[index]);
    if (!entry) continue;
    // Git uses two additional NUL-delimited paths for a rename or copy.
    let name = entry[3];
    if (!name) {
      name = records[index + 2];
      index += 2;
    }
    if (conflicts.has(name) || entry[1] === '-') continue;
    totals.added += Number(entry[1]);
    totals.removed += Number(entry[2]);
  }
}

export async function getLocalLineStats(path: string): Promise<LocalLineStats> {
  const changes = await getLocalChanges(path);
  const untracked = changes.unstaged.filter(({ status }) => status === '?');
  const conflicts = new Set(changes.unstaged.filter(({ status }) => status === 'U').map(({ path }) => path));
  const totals = { added: 0, removed: 0 };
  const options = ['--numstat', '-z', '--no-ext-diff', '--no-textconv', '--submodule=short'];
  if (changes.staged.length || changes.unstaged.some(({ status }) => status !== '?' && status !== 'U')) {
    const head = await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' });
    const base = head.trim() || (await git(path, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
    addNumstat(await git(path, ['diff', ...options, '--find-renames', base, '--']), totals, conflicts);
  }
  // Bound concurrent Git processes when the working tree has many untracked files.
  for (let start = 0; start < untracked.length; start += 8) {
    const results = await Promise.all(untracked.slice(start, start + 8).map(({ path: file }) =>
      git(path, ['diff', '--no-index', ...options, '--', '/dev/null', `./${file}`], { onExitOne: 'diff' })));
    for (const result of results) addNumstat(result, totals, conflicts);
  }
  return totals;
}

async function findLocalFile(path: string, group: ChangeGroup, filePath: string) {
  const changes = await getLocalChanges(path);
  const file = changes[group].find((change) => change.path === filePath);
  if (!file) throw new Error('This file has changed since the list was loaded. Refresh Local Changes.');
  return file;
}

const conflictTextLimit = 200_000;
type ConflictEntry = { mode: string; id: string; stage: string };

async function conflictEntries(path: string, file: string) {
  if (typeof file !== 'string' || !file || file.includes('\0')) throw new Error('Choose an unmerged file.');
  const records = (await git(path, ['ls-files', '--unmerged', '-z', '--', file])).split('\0')
    .filter((record) => record && record.slice(record.indexOf('\t') + 1) === file);
  if (!records.length) throw new Error('This file is no longer conflicted. Refresh Local Changes.');
  return {
    version: records.join('\0'),
    entries: records.map((record): ConflictEntry => {
      const [mode, id, stage] = record.slice(0, record.indexOf('\t')).split(' ');
      return { mode, id, stage };
    }),
  };
}

async function safeWorktreePath(path: string, file: string) {
  const wsl = wslLocation(path);
  if (wsl && /[\\:*?"<>|]/.test(file)) return;
  const root = await realpath(path);
  const worktree = join(root, file);
  const parent = await realpath(dirname(worktree)).catch(() => undefined);
  if (!parent) return;
  const linuxRoot = wslLocation(root);
  const linuxParent = wslLocation(parent);
  if (wsl && (!linuxRoot || !linuxParent || linuxRoot.distro.toLowerCase() !== linuxParent.distro.toLowerCase())) return;
  const inside = linuxRoot && linuxParent ? posix.relative(linuxRoot.path, linuxParent.path) : relative(root, parent);
  if (inside === '..' || inside.startsWith(wsl ? '../' : `..${sep}`) || isAbsolute(inside)) return;
  return join(parent, basename(worktree));
}

async function safeWorktreeFile(path: string, file: string) {
  const target = await safeWorktreePath(path, file);
  if (!target) return;
  return (await lstat(target).catch(() => undefined))?.isFile() ? target : undefined;
}

async function workingConflictText(path: string, file: string) {
  const target = await safeWorktreeFile(path, file);
  if (!target) return;
  const info = await lstat(target).catch(() => undefined);
  if (!info?.isFile() || info.size > conflictTextLimit) return;
  const text = await readFile(target, 'utf8');
  if (Buffer.byteLength(text) > conflictTextLimit || /[\0\uFFFD]/.test(text)) return;
  return { target, text, mode: info.mode };
}

async function conflictMarkerSize(path: string, file: string) {
  const [, , size] = (await git(path, ['check-attr', '-z', 'conflict-marker-size', '--', file])).split('\0');
  return /^[1-9]\d{0,2}$/.test(size) ? Number(size) : 7;
}

export async function getConflict(path: string, file: string): Promise<ConflictDetails> {
  const { version, entries } = await conflictEntries(path, file);
  async function preview(stage: string) {
    const entry = entries.find((item) => item.stage === stage);
    if (!entry) return;
    if (!entry.mode.startsWith('100') || Number(await git(path, ['cat-file', '-s', entry.id])) > conflictTextLimit) return { id: entry.id };
    const text = await git(path, ['cat-file', 'blob', entry.id]);
    return { id: entry.id, text: /[\0\uFFFD]/.test(text) ? undefined : text };
  }
  const [current, incoming, working, markerSize] = await Promise.all([
    preview('2'), preview('3'), workingConflictText(path, file), conflictMarkerSize(path, file),
  ]);
  return { version, markerSize, current, incoming, workingText: working?.text };
}

export async function resolveConflict(path: string, file: string, version: string, resolution: ConflictResolution) {
  const conflict = await conflictEntries(path, file);
  if (version !== conflict.version) throw new Error('The conflict changed. Reopen the file before resolving it.');
  if (!resolution || !['current', 'incoming', 'working', 'edit'].includes(resolution.kind)) throw new Error('Choose a conflict resolution.');
  const options = { timeout: 120_000 };
  if (resolution.kind === 'current' || resolution.kind === 'incoming') {
    const stage = resolution.kind === 'current' ? '2' : '3';
    const entry = conflict.entries.find((item) => item.stage === stage);
    if (!entry) {
      await git(path, ['rm', '--force', '--', file], options);
    } else {
      if (entry.mode !== '160000') await git(path, ['checkout-index', '--force', `--stage=${stage}`, '--', file], options);
      await git(path, ['update-index', '--cacheinfo', `${entry.mode},${entry.id},${file}`], options);
    }
    return;
  }

  const working = await workingConflictText(path, file);
  let text = working?.text;
  if (resolution.kind === 'edit') {
    if (!working || working.text !== resolution.original) throw new Error('The working file changed. Reopen it before saving.');
    if (typeof resolution.text !== 'string' || Buffer.byteLength(resolution.text) > conflictTextLimit || resolution.text.includes('\0')) {
      throw new Error('Enter a UTF-8 resolution under 200 KB.');
    }
    const lf = resolution.text.replace(/\r\n/g, '\n');
    text = working.text.includes('\r\n') && !/(^|[^\r])\n/.test(working.text) ? lf.replace(/\n/g, '\r\n') : lf;
  }
  if (text !== undefined && scanConflictBlocks(text, await conflictMarkerSize(path, file)).hasMarkers) {
    throw new Error('Remove the conflict markers before staging the resolution.');
  }
  if (resolution.kind === 'edit' && working && text !== undefined) {
    const temporary = await mkdtemp(join(dirname(working.target), '.git-titan-'));
    const replacement = join(temporary, 'resolution');
    try {
      await writeFile(replacement, text, 'utf8');
      const original = wslLocation(working.target);
      const copy = wslLocation(replacement);
      if (original && copy) {
        await exec('wsl.exe', wslCommand(original.distro, ['chmod', `--reference=${original.path}`, '--', copy.path]), { windowsHide: true, timeout: 20_000 });
      } else {
        await chmod(replacement, working.mode & 0o777);
      }
      const latest = await workingConflictText(path, file);
      if (latest?.target !== working.target || latest.text !== resolution.original) throw new Error('The working file changed. Reopen it before saving.');
      await rename(replacement, working.target);
    } finally {
      await rm(replacement, { force: true });
      await rmdir(temporary);
    }
  }
  await git(path, ['add', '--all', '--', file], options);
}

export async function setStaged(path: string, group: ChangeGroup, filePath: string) {
  const file = await findLocalFile(path, group, filePath);
  if (file.status === 'U') throw new Error('Open the conflict resolver to stage this file.');
  const paths = stagingPaths(file);
  // A path-limited reset works on an unborn branch and changes only the index.
  const command = group === 'staged' ? ['reset', '--quiet'] : ['add', file.status === 'D' ? '--update' : '--all'];
  await git(path, [...command, '--', ...paths], { timeout: 120_000 });
}

function stagingPaths(file: ChangedFile) {
  return file.status === 'R' && file.previousPath ? [file.previousPath, file.path] : [file.path];
}

async function discardState(path: string, group: ChangeGroup, filePath: string) {
  if ((group !== 'staged' && group !== 'unstaged') || typeof filePath !== 'string') throw new Error('Choose a local file change.');
  const changes = await getLocalChanges(path);
  const file = changes[group].find((change) => change.path === filePath);
  if (!file) throw new Error('This file has changed. Refresh Local Changes and try again.');
  const paths = stagingPaths(file);
  if (changes.unstaged.some((change) => change.status === 'U' && paths.includes(change.path))) {
    throw new Error('Open the conflict resolver to review this file.');
  }
  if (group === 'staged' && changes.staged.some((change) => paths.some((file) =>
    change.path.startsWith(`${file}/`) || change.previousPath?.startsWith(`${file}/`)))) {
    throw new Error('This change also affects files inside a directory. Review those changes separately.');
  }
  const [index, head, working] = await Promise.all([
    git(path, ['ls-files', '--stage', '-z', '--', ...paths]),
    group === 'staged' ? git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }) : '',
    Promise.all(paths.map(async (file) => {
      const info = await lstat(join(path, file), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) return null;
      if (!info.isFile() && !info.isSymbolicLink()) throw new Error('Discard applies to individual files. Review directories and submodules separately.');
      return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String);
    })),
  ]);
  const records = index.split('\0').filter(Boolean);
  if (records.some((record) => record.startsWith('160000 '))) throw new Error('Manage changes to the submodule from its repository.');
  if (records.some((record) => !paths.includes(record.slice(record.indexOf('\t') + 1)))) {
    throw new Error('This change also affects files inside a directory. Review those changes separately.');
  }
  const version = JSON.stringify([file.status, paths, index, head, working]);
  return { file, paths, head: head.trim(), version };
}

export async function prepareDiscardFile(path: string, group: ChangeGroup, filePath: string): Promise<DiscardFileTarget> {
  const { file, version } = await discardState(path, group, filePath);
  return { group, file, version };
}

export async function discardFile(path: string, target: DiscardFileTarget) {
  const { file, paths, head, version } = await discardState(path, target?.group, target?.file?.path);
  if (version !== target.version) throw new Error('This file changed after you opened the confirmation. Review it and try again.');
  if (file.status === '?') {
    const worktreeFile = await safeWorktreePath(path, file.path);
    if (!worktreeFile) throw new Error('Could not locate the untracked file inside this repository.');
    await unlink(worktreeFile);
    return;
  }
  const restore = ['restore', '--no-recurse-submodules', '--worktree'];
  const options = { timeout: 120_000 };
  // Unstaged additions and rename destinations can have an intent-to-add index entry.
  const intentToAdd = target.group === 'unstaged' && ['A', 'R', 'C'].includes(file.status);
  if (intentToAdd && file.status === 'R' && file.previousPath) {
    await git(path, [...restore, '--', file.previousPath], options);
  }
  if (target.group === 'staged' || intentToAdd) {
    const source = head || (await git(path, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
    await git(path, [...restore, '--staged', `--source=${source}`, '--', ...(intentToAdd ? [file.path] : paths)], options);
  } else {
    await git(path, [...restore, '--', ...paths], options);
  }
}

const pathspecInput = (paths: string[]) => ({ input: `${paths.join('\0')}\0`, timeout: 120_000 });
const fromPathspecs = ['--pathspec-from-file=-', '--pathspec-file-nul'];

async function discardAllState(path: string, group: ChangeGroup) {
  if (group !== 'staged' && group !== 'unstaged') throw new Error('Choose staged or unstaged changes.');
  const changes = await getLocalChanges(path);
  if (changes.unstaged.some((file) => file.status === 'U')) throw new Error('Resolve unmerged files before discarding all changes.');
  const files = changes[group];
  if (files.length === 0) throw new Error(`There are no ${group} changes to discard.`);
  const paths = [...new Set(files.flatMap(stagingPaths))];
  const [index, head, working] = await Promise.all([
    git(path, ['ls-files', '--stage', '-z'], { timeout: 120_000 }),
    git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    Promise.all(paths.map(async (file) => {
      const info = await lstat(join(path, file), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) return null;
      if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`${file} is a directory or submodule. Review it separately before discarding all changes.`);
      return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String);
    })),
  ]);
  const selected = new Set(paths);
  const records = index.split('\0').filter((record) => {
    const file = record.slice(record.indexOf('\t') + 1);
    if (paths.some((path) => file.startsWith(`${path}/`))) {
      throw new Error('These changes also affect files inside a directory. Review those changes separately.');
    }
    return selected.has(file);
  });
  if (records.some((record) => record.startsWith('160000 '))) throw new Error('Manage changes to submodules from their repositories.');
  const version = JSON.stringify([files, records, head, working]);
  return { files, head: head.trim(), version };
}

export async function prepareDiscardAll(path: string, group: ChangeGroup): Promise<DiscardAllTarget> {
  const { files, version } = await discardAllState(path, group);
  return { group, files, version };
}

export async function discardAll(path: string, target: DiscardAllTarget) {
  const { files, head, version } = await discardAllState(path, target?.group);
  if (version !== target.version) throw new Error('Local changes changed after you opened the confirmation. Review them and try again.');
  const restore = ['restore', '--no-recurse-submodules', '--worktree'];
  const source = async () => head || (await git(path, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
  if (target.group === 'staged') {
    await git(path, [...restore, '--staged', `--source=${await source()}`, ...fromPathspecs], pathspecInput([...new Set(files.flatMap(stagingPaths))]));
    return;
  }
  // Unstaged additions and rename destinations can have an intent-to-add index entry.
  const intentToAdd = files.filter((file) => ['A', 'R', 'C'].includes(file.status));
  const worktree = [
    ...files.filter((file) => file.status !== '?' && !intentToAdd.includes(file)).flatMap(stagingPaths),
    ...intentToAdd.flatMap((file) => file.status === 'R' && file.previousPath ? [file.previousPath] : []),
  ];
  if (worktree.length) await git(path, [...restore, ...fromPathspecs], pathspecInput([...new Set(worktree)]));
  if (intentToAdd.length) {
    await git(path, [...restore, '--staged', `--source=${await source()}`, ...fromPathspecs], pathspecInput(intentToAdd.map((file) => file.path)));
  }
  for (const file of files.filter((file) => file.status === '?')) {
    const worktreeFile = await safeWorktreePath(path, file.path);
    if (!worktreeFile) throw new Error(`Could not locate the untracked file ${file.path} inside this repository.`);
    await unlink(worktreeFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function localHunk(path: string, target: DiscardHunkTarget, rejectUnstagedOverlap: boolean) {
  if ((target?.group !== 'staged' && target?.group !== 'unstaged') ||
    typeof target.path !== 'string' || typeof target.hunk !== 'string' || !target.hunk) {
    throw new Error('Choose a hunk from a local file diff.');
  }
  const { group, path: filePath, hunk, lineOffsets } = target;
  const changes = await getLocalChanges(path);
  const file = changes[group].find((change) => change.path === filePath && change.status === 'M');
  if (!file || changes.unstaged.some((change) => change.path === filePath && change.status === 'U')) {
    throw new Error('This hunk is no longer in the local diff. Review the current changes and try again.');
  }
  const staged = group === 'staged';
  if (rejectUnstagedOverlap && staged && changes.unstaged.some((change) => change.path === filePath || change.previousPath === filePath)) {
    throw new Error('This file also has unstaged changes. Review them before discarding a staged hunk.');
  }
  const patch = parseTextHunks(await localTextPatch(path, file, staged));
  const match = patch?.hunks.find(({ text }) => text === hunk);
  if (!patch || !match) throw new Error('This hunk has changed. Review the current diff and try again.');
  if (lineOffsets !== undefined && !Array.isArray(lineOffsets)) throw new Error('Choose added or removed lines from this hunk.');
  return { staged, filePath, header: patch.header, hunk: match.text, lineOffsets };
}

const applyPatch = ['-c', 'apply.ignoreWhitespace=no', 'apply', '--unidiff-zero', '--whitespace=nowarn'];

// Moves an unstaged hunk into the index, or a staged hunk back out of it. The working tree is untouched.
export async function stageHunk(path: string, target: DiscardHunkTarget) {
  const { staged, header, hunk, lineOffsets } = await localHunk(path, target, false);
  // keepSelectedHunkChanges keeps the hunk's new side. Unstaging targets the index, which is the staged
  // diff's new side. Staging targets the unstaged diff's old side, so invert the hunk first.
  const selected = lineOffsets === undefined ? undefined : keepSelectedHunkChanges(staged ? hunk : invertHunk(hunk), lineOffsets);
  const reverse = staged || selected !== undefined;
  await git(path, [...applyPatch, '--cached', ...(reverse ? ['--reverse'] : []), '-'], { input: header + (selected ?? hunk), timeout: 120_000 });
}

export async function discardHunk(path: string, target: DiscardHunkTarget) {
  const { staged, filePath, header, hunk, lineOffsets } = await localHunk(path, target, true);
  const selectedPatch = lineOffsets === undefined ? hunk : keepSelectedHunkChanges(hunk, lineOffsets);

  // A preceding working-tree edit can leave stat data stale even when the contents match the index.
  if (staged) await git(path, ['add', '--refresh', '--', filePath]);
  await git(path, [...applyPatch, '--reverse', ...(staged ? ['--index'] : []), '-'], { input: header + selectedPatch, timeout: 120_000 });
}

export async function stageAll(path: string) {
  if ((await getLocalChanges(path)).unstaged.some((file) => file.status === 'U')) throw new Error('Resolve unmerged files before staging all changes.');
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
  if (await getCommitOperation(path)) throw new Error('Continue or abort the commit operation in progress.');
  const squash = await squashMessage(path);
  const input = squash.source && !(await currentMergeHead(path))
    ? `${message.trim()}\n\n${squashTrailers(squash.source, squash.sourceId)}` : message.trim();
  await git(path, ['commit', '--file=-'], { input, timeout: 120_000 });
}

export function stagedPatch(path: string) {
  return git(path, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', '--']);
}

async function validateBranchName(path: string, branch: string) {
  if (typeof branch !== 'string' || !branch || branch.includes('\0')) throw new Error('Enter a valid branch name.');
  const validated = await git(path, ['check-ref-format', '--branch', branch]);
  if (validated.replace(/\r?\n$/, '') !== branch) throw new Error('Enter a branch name.');
}

async function assertCanSwitchBranches(path: string) {
  if ((await squashMessage(path)).source) throw new Error('Commit or abort the squash before switching branches.');
  if (await getCommitOperation(path)) throw new Error('Continue or abort the commit operation before switching branches.');
}

export async function switchBranch(path: string, branch: string, create: boolean, start?: string) {
  await assertCanSwitchBranches(path);
  await validateBranchName(path, branch);
  // start is a commit id or a full refs/heads/ or refs/remotes/ name, validated by the caller.
  if (start !== undefined && (!create || !(objectId.test(start) || /^refs\/(heads|remotes)\/[^\0]+$/.test(start)))) {
    throw new Error('Choose a commit or branch to create the branch from.');
  }
  await git(path, ['switch', '--no-guess', '--no-overwrite-ignore',
    ...(create ? ['--no-track', '-c', branch, ...(start ? [start] : [])] : ['--', branch])], { timeout: 120_000 });
}

export async function renameBranch(path: string, branch: string, newName: string) {
  await validateBranchName(path, newName);
  await git(path, ['branch', '--move', '--', branch, newName], { timeout: 120_000 });
}

export async function createTag(path: string, name: string, id: string, message?: string) {
  if (typeof name !== 'string' || !name.trim() || name.includes('\0') || !objectId.test(id)) throw new Error('Enter a valid tag name.');
  if (message !== undefined && (typeof message !== 'string' || message.includes('\0'))) throw new Error('Enter a valid tag message.');
  try {
    await git(path, ['check-ref-format', `refs/tags/${name}`]);
  } catch {
    throw new Error(`"${name}" is not a valid tag name.`);
  }
  if (await git(path, ['rev-parse', '--verify', '--quiet', `refs/tags/${name}`], { onExitOne: 'empty' })) {
    throw new Error(`A tag named "${name}" already exists.`);
  }
  // A message makes an annotated tag; without one the tag is lightweight.
  await git(path, ['tag', ...(message?.trim() ? ['--annotate', '--file=-'] : []), '--', name, id],
    message?.trim() ? { input: message } : {});
}

export async function deleteLocalBranch(path: string, branch: string, expectedId: string, force: boolean) {
  const tip = await git(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { onExitOne: 'empty' });
  if (!tip || tip.trim() !== expectedId) throw new Error('The local branch changed. Reopen the repository before trying again.');
  try {
    await git(path, ['branch', force ? '-D' : '--delete', '--', branch], { timeout: 120_000, locale: 'C' });
  } catch (reason) {
    if (!force && reason instanceof Error && /^error: (?:the )?branch .+ is not fully merged\.?\r?$/im.test(reason.message)) return 'unmerged';
    throw reason;
  }
  return 'deleted';
}

export async function mergeBranches(path: string, source: string, destination: string, expectedBranch: string, squash: boolean) {
  const sourceRef = `refs/heads/${source}`;
  const [branch, changes, sourceId, destinationId] = await Promise.all([
    currentBranch(path), getLocalChanges(path),
    git(path, ['rev-parse', '--verify', '--quiet', sourceRef], { onExitOne: 'empty' }),
    git(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${destination}`], { onExitOne: 'empty' }),
  ]);
  if (!sourceId || !destinationId) throw new Error('A branch no longer exists. Refresh the repository and try again.');
  if (branch !== expectedBranch) throw new Error('The checked-out branch changed. Review the current branch and try again.');
  if (changes.mergeHead || changes.squashSource || changes.commitOperation) throw new Error('Finish the Git operation in progress before merging branches.');
  if (changes.staged.length || changes.unstaged.some((file) => file.status !== '?')) {
    throw new Error('Commit or stash your tracked changes before merging branches.');
  }
  if (squash && (await squashMessage(path)).text !== undefined) throw new Error('Finish the squash already in progress.');
  if (branch !== destination) await switchBranch(path, destination, false);
  if (await currentBranch(path) !== destination) throw new Error('The destination branch is no longer checked out.');
  if (!squash) {
    await git(path, ['merge', '--no-edit', '--no-autostash', '--no-overwrite-ignore', '--', sourceRef], { timeout: 120_000 });
    return;
  }
  try {
    await git(path, ['merge', '--squash', '--ff', '--no-autostash', '--no-overwrite-ignore', '--', sourceId.trim()], { timeout: 120_000 });
  } finally {
    const pending = await squashMessage(path);
    if (pending.text !== undefined) await appendFile(pending.file, `\n\n${squashTrailers(source, sourceId.trim())}\n`, 'utf8');
  }
}

export async function abortMerge(path: string, expected: string, squash: boolean) {
  const mergeHead = await currentMergeHead(path);
  if (squash) {
    if (mergeHead || (await squashMessage(path)).source !== expected) throw new Error('The squash changed. Review it before trying again.');
    await git(path, ['update-index', '--unmerged', '--refresh'], { onExitOne: 'empty' });
    await git(path, ['reset', '--merge', 'HEAD'], { timeout: 120_000 });
    return;
  }
  if (!mergeHead) throw new Error('There is no merge in progress.');
  if (mergeHead !== expected) throw new Error('The merge changed. Review it before trying again.');
  // Choosing a side can stage the exact blob without recording the working file's stat data.
  await git(path, ['update-index', '--unmerged', '--refresh'], { onExitOne: 'empty' });
  await git(path, ['merge', '--abort'], { timeout: 120_000 });
}

export async function applyCommitOperation(path: string, operation: CommitOperation, commit: Commit, branch: string, head: string, mainline?: number) {
  if (commit.parents.length > 1
    ? typeof mainline !== 'number' || !Number.isInteger(mainline) || mainline < 1 || mainline > commit.parents.length
    : mainline !== undefined) {
    throw new Error('Choose a valid mainline parent for the merge commit.');
  }
  const [changes, busy] = await Promise.all([
    getLocalChanges(path), hasGitState(path, ['rebase-merge', 'rebase-apply', 'sequencer']),
  ]);
  if (busy || changes.mergeHead || changes.squashSource || changes.commitOperation) {
    throw new Error('Finish the Git operation in progress before starting a revert or cherry-pick.');
  }
  if (changes.staged.length || changes.unstaged.some(({ status }) => status !== '?')) {
    throw new Error('Commit or stash your tracked changes before starting a revert or cherry-pick.');
  }
  const parent = commit.parents[(mainline ?? 1) - 1];
  const revisions = parent ? (operation === 'revert' ? [commit.id, parent] : [parent, commit.id])
    : ['--root', ...(operation === 'revert' ? ['-R'] : []), commit.id];
  await protectIgnoredFiles(path, revisions);
  const [checkedOutBranch, checkedOutHead] = await Promise.all([
    currentBranch(path), git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
  ]);
  if (!checkedOutHead) throw new Error('Check out a commit before starting a revert or cherry-pick.');
  if (checkedOutHead.trim() !== head || checkedOutBranch !== branch) {
    throw new Error('The checkout changed. Review the current branch and try again.');
  }
  await git(path, [operation, '--no-edit', ...(mainline === undefined ? [] : ['--mainline', String(mainline)]), '--', commit.id], { timeout: 120_000 });
}

async function protectIgnoredFiles(path: string, revisions: string[], untracked = false) {
  // Git's sequencer can overwrite ignored files when applying a commit, and a hard reset overwrites any untracked file.
  const ignored = await git(path, ['ls-files', '--others', ...(untracked ? [] : ['--ignored', '--exclude-standard']), '--directory', '-z']);
  if (!ignored) return;
  const [files, ignoreCase] = await Promise.all([
    diffFiles(path, revisions), git(path, ['config', '--type=bool', '--get', 'core.ignoreCase'], { onExitOne: 'empty' }),
  ]);
  const normalize = (file: string) => ignoreCase.trim() === 'true' ? file.toLowerCase() : file;
  const paths = ignored.split('\0').filter(Boolean).map((file) => normalize(file.replace(/\/$/, '')));
  const ignoredPaths = new Set(paths);
  for (const file of files) {
    if (file.status === 'D') continue;
    const target = normalize(file.path);
    if (ignoredPaths.has(target) || paths.some((entry) => entry.startsWith(`${target}/`))) {
      throw new Error(`Move the ${untracked ? 'untracked' : 'ignored'} files at ${file.path} before ${untracked ? 'resetting' : 'applying this commit'}.`);
    }
    if (paths.some((entry) => target.startsWith(`${entry}/`))) {
      const exists = await lstat(join(path, file.path)).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        if (error.code === 'ENOTDIR') return true;
        throw error;
      });
      if (exists) throw new Error(`Move the ${untracked ? 'untracked' : 'ignored'} files blocking ${file.path} before ${untracked ? 'resetting' : 'applying this commit'}.`);
    }
  }
}

export async function finishCommitOperation(path: string, pending: PendingCommitOperation, action: 'continue' | 'abort') {
  const current = await getCommitOperation(path);
  if (!current || current.operation !== pending?.operation || current.id !== pending.id) {
    throw new Error('The commit operation changed. Refresh Local Changes and try again.');
  }
  if (action === 'abort') await git(path, ['update-index', '--unmerged', '--refresh'], { onExitOne: 'empty' });
  await git(path, ['-c', 'core.editor=true', current.operation, `--${action}`], { timeout: 120_000 });
}

export async function isOnCheckout(path: string, id: string) {
  return (await git(path, ['merge-base', '--is-ancestor', id, 'HEAD'], { onExitOne: 'missing' })) !== 'missing';
}

export async function editCommitMessage(path: string, commit: Commit, message: string, branch: string, head: string) {
  if (typeof message !== 'string' || message.includes('\0')) throw new Error('Enter a valid commit message.');
  // Apply Git's default commit cleanup: trailing whitespace and repeated blank lines are removed.
  const text = await git(path, ['stripspace'], { input: message });
  if (!text.trim()) throw new Error('Enter a commit message.');
  const [checkedOutBranch, checkedOutHead, busy, mergeHead, squash, operation] = await Promise.all([
    currentBranch(path), git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    hasGitState(path, ['rebase-merge', 'rebase-apply', 'sequencer']), currentMergeHead(path), squashMessage(path), getCommitOperation(path),
  ]);
  if (busy || mergeHead || squash.text !== undefined || operation) {
    throw new Error('Finish the Git operation in progress before editing a commit message.');
  }
  if (!checkedOutHead || checkedOutHead.trim() !== head || checkedOutBranch !== branch) {
    throw new Error('The checkout changed. Review the current branch and try again.');
  }
  if (!(await isOnCheckout(path, commit.id))) throw new Error('Only commits on the checked-out branch can be edited.');

  // Rewrite the commit and every descendant up to HEAD without touching the index or working tree.
  // Trees stay the same, so HEAD keeps its content and only the commit objects change.
  const descendants = (await git(path, ['rev-list', '--reverse', '--topo-order', '--ancestry-path', `${commit.id}..${head}`, '--']))
    .split(/\r?\n/).filter(Boolean);
  const committer = (await git(path, ['var', 'GIT_COMMITTER_IDENT'])).trim();
  const rewritten = new Map<string, string>();
  for (const id of [commit.id, ...descendants]) {
    const raw = await git(path, ['cat-file', 'commit', id], { encoding: 'latin1' });
    const split = raw.indexOf('\n\n');
    const header = split < 0 ? raw.replace(/\n$/, '') : raw.slice(0, split);
    const body = split < 0 ? '' : raw.slice(split + 2);
    const fields = header.split('\n').reduce<string[]>((entries, line) => {
      if (line.startsWith(' ') && entries.length) entries[entries.length - 1] += `\n${line}`;
      else entries.push(line);
      return entries;
    }, []);
    const reworded = id === commit.id;
    const kept = fields.flatMap((field) => {
      const [name, value] = [field.slice(0, field.indexOf(' ')), field.slice(field.indexOf(' ') + 1)];
      if (name === 'parent') return [`parent ${rewritten.get(value) ?? value}`];
      if (name === 'committer') return [`committer ${committer}`];
      // Signatures no longer match the rewritten content.
      if (name === 'gpgsig' || name === 'gpgsig-sha256') return [];
      if (name === 'encoding' && reworded) return [];
      return [field];
    });
    const object = Buffer.concat([
      Buffer.from(`${kept.join('\n')}\n\n`, 'latin1'),
      reworded ? Buffer.from(text, 'utf8') : Buffer.from(body, 'latin1'),
    ]);
    rewritten.set(id, (await git(path, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: object })).trim());
  }
  const tip = rewritten.get(descendants.at(-1) ?? commit.id)!;
  const ref = branch ? [`refs/heads/${branch}`] : ['--no-deref', 'HEAD'];
  await git(path, ['update-ref', '-m', `edit commit message: ${commit.id}`, ...ref, tip, head]);
  return rewritten.get(commit.id)!;
}

export async function resetToCommit(path: string, commit: Commit, mode: ResetMode, branch: string, head: string) {
  if (mode !== 'soft' && mode !== 'mixed' && mode !== 'hard') throw new Error('Choose a valid reset mode.');
  const [checkedOutBranch, checkedOutHead, busy, mergeHead, squash, operation] = await Promise.all([
    currentBranch(path), git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'], { onExitOne: 'empty' }),
    hasGitState(path, ['rebase-merge', 'rebase-apply', 'sequencer']), currentMergeHead(path), squashMessage(path), getCommitOperation(path),
  ]);
  if (busy || mergeHead || squash.text !== undefined || operation) {
    throw new Error('Finish the Git operation in progress before resetting.');
  }
  if (!checkedOutHead || checkedOutHead.trim() !== head || checkedOutBranch !== branch) {
    throw new Error('The checkout changed. Review the current branch and try again.');
  }
  if (mode === 'hard') await protectIgnoredFiles(path, [head, commit.id], true);
  await git(path, ['reset', '--quiet', `--${mode}`, commit.id, '--'], { timeout: 120_000 });
}

export async function divergedUpstream(path: string, branch: string) {
  // The remote-tracking commit becomes the lease, so a force push fails if the remote moved since the last fetch.
  const [upstream, local] = (await git(path, ['for-each-ref', '--format=%(upstream)%00%(objectname)', `refs/heads/${branch}`])).trim().split('\0');
  if (!upstream?.startsWith('refs/remotes/') || !local) return undefined;
  const tracking = await git(path, ['rev-parse', '--verify', '--quiet', `${upstream}^{commit}`], { onExitOne: 'empty' });
  if (!tracking.trim()) return undefined;
  const contained = await git(path, ['merge-base', '--is-ancestor', tracking.trim(), local], { onExitOne: 'missing' });
  return contained === 'missing' ? tracking.trim() : undefined;
}

export async function syncBranch(path: string, action: RemoteAction, expectedBranch: string, chosenRemote?: string, lease?: string) {
  const branch = await currentBranch(path);
  if (!branch) throw new Error('Check out a local branch before pushing or pulling.');
  if (branch !== expectedBranch) throw new Error('The checked-out branch has changed. Check the current branch and try again.');
  const { remotes, upstream } = await remoteSettings(path, branch);
  const network = { network: true, timeout: 120_000 };

  if (lease !== undefined && (action !== 'push' || typeof lease !== 'string' || !objectId.test(lease) || !upstream || chosenRemote)) {
    throw new Error('Force push needs the branch upstream and the remote commit it replaces.');
  }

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
    'push', ...(lease ? [`--force-with-lease=${upstream!.ref}:${lease}`] : ['--no-force']), '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
    ...(upstream ? [] : ['--set-upstream']), '--', remote, `${source}:${upstream?.ref ?? source}`,
  ], network);
}

function matchRefPattern(pattern: string, ref: string) {
  const wildcard = pattern.indexOf('*');
  if (wildcard === -1) return pattern === ref ? '' : undefined;
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  if (ref.length >= prefix.length + suffix.length && ref.startsWith(prefix) && ref.endsWith(suffix)) {
    return ref.slice(prefix.length, ref.length - suffix.length);
  }
}

export async function getRemoteBranchTarget(path: string, trackingName: string): Promise<RemoteBranchTarget> {
  const trackingRef = `refs/remotes/${trackingName}`;
  const [tip, remotes] = await Promise.all([
    git(path, ['rev-parse', '--verify', '--quiet', trackingRef], { onExitOne: 'empty' }),
    git(path, ['remote']),
  ]);
  const id = tip.trim();
  if (!id) throw new Error('This remote branch is no longer in the repository list.');

  const targets = (await Promise.all(remotes.trimEnd().split(/\r?\n/).filter(Boolean).map(async (remote) => {
    const output = await git(path, ['config', '--get-all', `remote.${remote}.fetch`], { onExitOne: 'empty' });
    const specs = output.trimEnd().split(/\r?\n/);
    const refs = new Set<string>();
    for (const spec of specs) {
      if (spec.startsWith('^')) continue;
      const [source, destination] = spec.replace(/^\+/, '').split(':');
      if (!source.startsWith('refs/heads/') || !destination) continue;
      const matched = matchRefPattern(destination, trackingRef);
      if (matched === undefined) continue;
      const ref = source.replace('*', () => matched);
      if (specs.some((excluded) => excluded.startsWith('^') && matchRefPattern(excluded.slice(1), ref) !== undefined)) continue;
      refs.add(ref);
    }
    return [...refs].map((ref) => ({ trackingName, remote, ref, id }));
  }))).flat();
  if (targets.length !== 1) throw new Error('This branch does not map to exactly one branch on a configured remote. Check the remote fetch settings.');
  return targets[0];
}

export async function checkoutRemoteBranch(path: string, trackingName: string): Promise<{ branch: string; created: boolean }> {
  const target = await getRemoteBranchTarget(path, trackingName);
  const branch = target.ref.slice('refs/heads/'.length);
  await assertCanSwitchBranches(path);
  await validateBranchName(path, branch);
  const local = await git(path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { onExitOne: 'empty' });
  if (local.trim()) {
    const { upstream } = await remoteSettings(path, branch);
    if (upstream?.remote !== target.remote || upstream.ref !== target.ref) {
      throw new Error(`A local branch named “${branch}” already exists and does not track ${trackingName}. Rename the local branch, then try again.`);
    }
    await git(path, ['switch', '--no-guess', '--no-overwrite-ignore', '--', branch], { timeout: 120_000 });
    return { branch, created: false };
  }
  await git(path, ['switch', '--no-guess', '--no-overwrite-ignore', '--track', '-c', branch, `refs/remotes/${trackingName}`], { timeout: 120_000 });
  return { branch, created: true };
}

export async function deleteRemoteBranch(path: string, expected: RemoteBranchTarget) {
  const target = await getRemoteBranchTarget(path, expected.trackingName);
  if (target.id !== expected.id || target.remote !== expected.remote || target.ref !== expected.ref) {
    throw new Error('The remote branch changed. Review it before trying again.');
  }
  const urls = await git(path, ['remote', 'get-url', '--push', '--all', target.remote]);
  const destinations = urls.trimEnd().split(/\r?\n/);
  if (destinations.length !== 1) {
    throw new Error('This remote has multiple push destinations. Choose a remote with one push destination to delete a branch.');
  }
  const branch = target.ref.slice('refs/heads/'.length);
  const defaultBranchError = () => new Error(`“${branch}” is the default branch on “${target.remote}”. Change the default branch on the remote server, then try again.`);
  const remoteHead = await git(path, ['ls-remote', '--symref', '--', destinations[0], 'HEAD'], { network: true, timeout: 10_000 })
    .catch(() => '');
  if (/^ref: (\S+)\tHEAD\r?$/m.exec(remoteHead)?.[1] === target.ref) throw defaultBranchError();

  try {
    await git(path, [
      'push', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no',
      `--force-with-lease=${target.ref}:${target.id}`, '--delete', '--', target.remote, target.ref,
    ], { network: true, timeout: 120_000 });
  } catch (reason) {
    if (reason instanceof Error && /refusing to delete the (?:current|default) branch/i.test(reason.message)) throw defaultBranchError();
    throw reason;
  }

  // Git updates one tracking ref per pushed ref. An additional fetch mapping can leave the selected alias behind.
  const trackingRef = `refs/remotes/${target.trackingName}`;
  try {
    const tip = await git(path, ['rev-parse', '--verify', '--quiet', trackingRef], { onExitOne: 'empty' });
    if (tip.trim() === target.id) await git(path, ['update-ref', '--no-deref', '-d', trackingRef, target.id]);
  } catch (reason) {
    throw new Error(`Remote branch deleted. The local tracking ref could not be refreshed.\n${reason instanceof Error ? reason.message : String(reason)}`);
  }
}

export async function getStashes(path: string): Promise<StashEntry[]> {
  const output = await git(path, ['stash', 'list', '--no-notes', '--no-show-signature', '--encoding=UTF-8', '-z', '--format=%H%x00%P%x00%cI%x00%gs']);
  const fields = output.split('\0');
  const entries: StashEntry[] = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [id, parents, date, summary] = fields.slice(index, index + 4);
    entries.push({ selector: `stash@{${entries.length}}`, id, summary, base: parents.split(' ')[0], date });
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

export async function getStashDiff(path: string, id: string, group: StashGroup, index: number, wholeFile?: boolean) {
  const revisions = (await stashRevisions(path, id))[group];
  const file = revisions && Number.isInteger(index) ? (await diffFiles(path, revisions))[index] : undefined;
  if (!revisions || !file) throw new Error('The file is outside the selected stash.');
  return filePatch(path, revisions, file, wholeFile);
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
      const branch = await currentBranch(path);
      const message = action.message.trim() || (branch ? `WIP on ${branch}` : 'WIP on detached HEAD');
      await git(path, ['stash', 'push', ...(action.includeUntracked ? ['--include-untracked'] : []), ...(message ? ['--message', message] : [])], options);
    } else if (action.kind === 'rename') {
      await renameStash(path, before, action, options);
    } else {
      const entry = before.find(({ selector, id }) => selector === action.selector && id === action.id);
      if (!entry) throw new Error('The stash list has changed. Select the stash again.');
      const args = action.kind === 'drop' ? ['drop', '--', entry.selector]
        : [action.kind, '--index', '--', action.kind === 'apply' ? entry.id : entry.selector];
      await git(path, ['stash', ...args], options);
    }
  } catch (reason) {
    error = reason instanceof Error ? reason.message : String(reason);
  }

  const stashes = await getStashes(path);
  if (error) return { stashes, error };
  if (action.kind === 'apply') return { stashes, feedback: 'Stash applied.' };
  if (action.kind === 'pop') return { stashes, feedback: 'Stash popped.' };
  if (action.kind === 'drop') return { stashes, feedback: 'Stash removed.' };
  if (action.kind === 'rename') return { stashes, feedback: 'Stash message updated.' };
  const saved = before.length !== stashes.length || before[0]?.id !== stashes[0]?.id;
  return { stashes, feedback: saved ? 'Changes stashed.' : 'No changes to stash.' };
}

async function renameStash(path: string, stashes: StashEntry[], action: Extract<StashAction, { kind: 'rename' }>, options: { timeout: number; literalPathspecs: boolean }) {
  if (typeof action.message !== 'string' || /[\0\r\n]/.test(action.message) || !action.message.trim()) throw new Error('Enter a stash message.');
  const index = stashes.findIndex(({ selector, id }) => selector === action.selector && id === action.id);
  if (index < 0) throw new Error('The stash list has changed. Select the stash again.');
  // Git cannot rename a stash entry, so the entries above it are dropped and stored again in order.
  const moved = stashes.slice(0, index + 1);
  let dropped = 0;
  let failure: unknown;
  try {
    for (; dropped < moved.length; dropped++) await git(path, ['stash', 'drop', '--quiet', '--', 'stash@{0}'], options);
  } catch (reason) {
    failure = reason;
  }
  for (let position = dropped - 1; position >= 0; position--) {
    const entry = moved[position];
    const message = failure === undefined && position === index ? action.message.trim() : entry.summary;
    try {
      await git(path, ['stash', 'store', '--quiet', '--message', message, entry.id], options);
    } catch (reason) {
      const lost = moved.slice(0, position + 1).map(({ id }) => `git stash store ${id}`).join('\n');
      throw new Error(`${reason instanceof Error ? reason.message : String(reason)}\nRestore the remaining stashes with:\n${lost}`);
    }
  }
  if (failure !== undefined) throw failure;
}
