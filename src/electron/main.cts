import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, protocol, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { spawn } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateCommitMessage, isCommitAgent } from './commit-agents.cjs';
import { avatarFor, onAvatarChange } from './avatars.cjs';
import { clearCommandHistory, commandHistory, commandOutput, observeCommands, recordRepositoryOpen, withCommandHistory } from './commands.cjs';
import { defaultWslFolder } from './wsl.cjs';
import { abortMerge, applyCommitOperation, checkoutRemoteBranch, createCommit, createTag, openOrInitRepository, deleteLocalBranch, deleteRemoteBranch, discardAll, discardFile, divergedUpstream, editCommitMessage, isOnCheckout, discardHunk, stageHunk, fetchRemoteBranches, findCommitsByMessage, findCommitsBySha, finishCommitOperation, getConflict, getDetails, getDiff, getBranchHistory, getFileHistory, getLocalChanges, getLocalDiff, getLocalLineStats, getPullRequestSources, getRemoteBranchTarget, getStashDetails, getStashDiff, getStashes, getTrackedFiles, githubSlugs, mergeBranches, openRepository, prepareDiscardAll, prepareDiscardFile, refreshRepository, renameBranch, resetToCommit, resolveConflict, setStaged, stageAll, switchBranch, syncBranch, unstageAll, updateStashes } from './git.cjs';
import type { BranchDeletion, BranchStart, BulkBranchMenuTarget, ChangeGroup, Commit, CommitDetails, CommitOperation, CommitOperationAction, ConflictResolution, DiscardAllTarget, DiscardFileTarget, DiscardHunkTarget, FileHistoryEntry, RemoteAction, RemoteBranchTarget, Repository, RepositoryTab, RepositoryUpdate, ResetMode, StashAction, StashGroup, TabSession } from '../shared.js';

const page = 'titan://app/index.html';

// Squirrel invokes the executable with these arguments during installation and removal.
function handleInstallerEvent() {
  if (process.platform !== 'win32') return false;
  const event = process.argv[1];
  if (!['--squirrel-install', '--squirrel-updated', '--squirrel-uninstall', '--squirrel-obsolete'].includes(event)) return false;
  if (event === '--squirrel-obsolete') {
    app.quit();
    return true;
  }
  const update = resolve(dirname(process.execPath), '..', 'Update.exe');
  const action = event === '--squirrel-uninstall' ? '--removeShortcut' : '--createShortcut';
  const child = spawn(update, [action, basename(process.execPath)], { detached: true, stdio: 'ignore' });
  child.on('error', () => app.quit());
  child.on('close', () => app.quit());
  child.unref();
  return true;
}

const installerEvent = handleInstallerEvent();
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('com.squirrel.git_titan.git-titan');
const dist = join(__dirname, '../../dist');
const icon = join(dist, process.platform === 'linux' ? 'assets/git-titan-macos.png' : 'assets/git-titan.png');
let window: BrowserWindow | null = null;
let session: TabSession = { tabs: [], activePath: null };
let restoring: Promise<void> | undefined;
let cachedDetails: { path: string; id: string; result: Promise<CommitDetails> } | undefined;
const searchedCommits = new Map<string, Map<string, Commit>>();
const fileHistories = new Map<string, Map<string, Map<string, FileHistoryEntry>>>();
const mutations = new Set<string>();
let mutationRevision = 0;
const remoteRefreshInterval = 30_000;
const remoteRefreshes = new Map<string, { nextAt: number; pending?: Promise<string[]> }>();

protocol.registerSchemesAsPrivileged([{ scheme: 'titan', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

function requireWindow(event: IpcMainInvokeEvent) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== page) {
    throw new Error('This action is available only in the Git Titan window.');
  }
  return window;
}

function requireCommit(event: IpcMainInvokeEvent, path: string, id: string) {
  const commit = requireRepository(event, path).commits.find((entry) => entry.id === id) ?? searchedCommits.get(path)?.get(id);
  if (!commit) throw new Error('The commit is outside the loaded history and search results.');
  return commit;
}

function requireFileHistoryEntry(event: IpcMainInvokeEvent, path: string, file: string, id: string, start?: string) {
  requireRepository(event, path);
  const entry = fileHistories.get(path)?.get(JSON.stringify([file, start]))?.get(id);
  if (!entry) throw new Error('This commit is outside the file history.');
  return entry;
}

const repositorySlugs = new Map<string, Promise<string[]>>();

// GitHub repositories behind a repository's remotes, looked up again when its remotes change.
function slugsFor(repo: Repository) {
  const key = `${repo.path}\0${repo.remotes.join('\0')}`;
  let slugs = repositorySlugs.get(key);
  if (!slugs) {
    slugs = withCommandHistory(false, () => githubSlugs(repo)).then((found) => [...found], (error) => {
      repositorySlugs.delete(key);
      throw error;
    });
    repositorySlugs.set(key, slugs);
  }
  return slugs;
}

function requireRepository(event: IpcMainInvokeEvent, path: string) {
  requireWindow(event);
  const tab = session.tabs.find((entry) => entry.path === path);
  if (!tab || !('repo' in tab)) throw new Error('Open a repository to use this action.');
  return tab.repo;
}

async function searchCommits(path: string, run: () => Promise<Commit[]>) {
  const results = await withCommandHistory(path, run);
  if (session.tabs.some((tab) => tab.path === path)) {
    const commits = searchedCommits.get(path) ?? new Map<string, Commit>();
    for (const commit of results) commits.set(commit.id, commit);
    searchedCommits.set(path, commits);
  }
  return results;
}

function branchStartRevision(event: IpcMainInvokeEvent, path: string, start: BranchStart) {
  if (start?.kind === 'commit') return requireCommit(event, path, start.name).id;
  const kind = start?.kind;
  if ((kind !== 'branch' && kind !== 'remote') || !requireRepository(event, path).refs.some((ref) => ref.kind === kind && ref.name === start.name)) {
    throw new Error('This branch is no longer in the repository list.');
  }
  return `refs/${kind === 'branch' ? 'heads' : 'remotes'}/${start.name}`;
}

function hasBranch(repo: Repository, name: string, kind: 'branch' | 'remote') {
  if (!name || (kind !== 'branch' && kind !== 'remote')) return false;
  return (kind === 'branch' && !repo.head && repo.branch === name) || repo.refs.some((ref) => ref.kind === kind && ref.name === name);
}

async function mutate<T>(event: IpcMainInvokeEvent, path: string, operation: () => Promise<T>, waitForRemote = false) {
  requireRepository(event, path);
  if (mutations.has(path)) throw new Error('Another Git operation is running for this repository.');
  mutations.add(path);
  mutationRevision++;
  try {
    if (waitForRemote) await remoteRefreshes.get(path)?.pending;
    return await withCommandHistory(path, operation);
  } finally {
    mutations.delete(path);
  }
}

function refreshRemoteBranches(repo: Repository) {
  const { path, remotes } = repo;
  if (!window?.isFocused() || window.isMinimized() || session.activePath !== path || mutations.has(path)) return;
  const refresh = remoteRefreshes.get(path);
  if (!remotes.length || refresh?.pending || (refresh && refresh.nextAt > Date.now())) return;
  void fetchRepositoryRemotes(repo, false);
}

function fetchRepositoryRemotes(repo: Repository, manual: boolean) {
  const { path } = repo;
  const current: { nextAt: number; pending?: Promise<string[]> } = { nextAt: Infinity };
  remoteRefreshes.set(path, current);
  current.pending = withCommandHistory(manual ? path : false, () => fetchRemoteBranches(repo, manual)).finally(() => {
    current.pending = undefined;
    current.nextAt = Date.now() + remoteRefreshInterval;
    if (!session.tabs.some((tab) => tab.path === path)) remoteRefreshes.delete(path);
  });
  return current.pending;
}

function replaceRepository(repo: Repository) {
  const { path } = repo;
  session = { ...session, tabs: session.tabs.map((tab) => tab.path === path ? { path, name: repo.name, repo } : tab) };
  if (cachedDetails?.path === path) cachedDetails = undefined;
}

async function reloadRepository(path: string): Promise<RepositoryUpdate> {
  try {
    const repo = await openRepository(path);
    if (repo.path !== path) throw new Error('The repository root has changed.');
    replaceRepository(repo);
    return { repo };
  } catch (error) {
    return { refreshError: error instanceof Error ? error.message : String(error) };
  }
}

function sessionPath() {
  return join(app.getPath('userData'), 'repository-tabs.json');
}

function saveSession(next: TabSession) {
  const destination = sessionPath();
  const temporary = `${destination}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ paths: next.tabs.map(({ path }) => path), activePath: next.activePath }), { mode: 0o600 });
  renameSync(temporary, destination);
  session = next;
  return session;
}

async function restoreSession() {
  let saved: { paths?: unknown; activePath?: unknown };
  try {
    saved = JSON.parse(readFileSync(sessionPath(), 'utf8')) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  const paths = Array.isArray(saved.paths) ? [...new Set(saved.paths.filter((path): path is string => typeof path === 'string' && isAbsolute(path)))] : [];
  const tabs: RepositoryTab[] = [];
  for (const path of paths) {
    try {
      const repo = await openRepository(path);
      if (repo.path !== path) throw new Error('This folder is no longer the root of the saved repository.');
      tabs.push({ path, name: repo.name, repo });
    } catch (error) {
      tabs.push({ path, name: basename(path), error: error instanceof Error ? error.message : String(error) });
    }
  }
  session = { tabs, activePath: tabs.find(({ path }) => path === saved.activePath)?.path ?? tabs[0]?.path ?? null };
}

function createWindow() {
  const next = new BrowserWindow({
    title: 'Git Titan', width: 1420, height: 900, minWidth: 900, minHeight: 580,
    backgroundColor: '#101317', autoHideMenuBar: true, icon,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), additionalArguments: [`--titan-version=${app.getVersion()}`], sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window = next;
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  next.webContents.on('will-navigate', (event) => event.preventDefault());
  next.on('focus', () => {
    const tab = session.tabs.find(({ path }) => path === session.activePath);
    if (tab && 'repo' in tab) refreshRemoteBranches(tab.repo);
  });
  next.on('closed', () => {
    window = null;
    cachedDetails = undefined;
  });
  void next.loadURL(page);
}

if (!installerEvent) app.whenReady().then(() => {
  app.dock?.setIcon(join(dist, 'assets/git-titan-macos.png'));
  protocol.handle('titan', (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || !/^\/(?:index\.html|assets\/[\w.-]+)$/.test(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(join(dist, url.pathname.slice(1))).href);
  });

  onAvatarChange((email, image) => {
    if (window && !window.webContents.isDestroyed()) window.webContents.send('avatars:updated', email, image);
  });
  observeCommands((entry) => {
    if (window && !window.webContents.isDestroyed()) window.webContents.send('commands:updated', entry);
  });
  ipcMain.handle('commands:history', (event, path: string | null) => {
    requireWindow(event);
    if (path === null || session.tabs.some((tab) => tab.path === path)) return commandHistory(path);
    return [];
  });
  ipcMain.handle('commands:output', (event, path: string | null, id: number) => {
    requireWindow(event);
    if (path === null || session.tabs.some((tab) => tab.path === path)) return commandOutput(path, id);
  });
  ipcMain.handle('commands:clear', (event, path: string | null) => {
    requireWindow(event);
    if (path !== null && !session.tabs.some((tab) => tab.path === path)) throw new Error('Repository tab is closed.');
    return clearCommandHistory(path);
  });

  ipcMain.handle('repo:session', async (event) => {
    requireWindow(event);
    await (restoring ??= withCommandHistory(false, restoreSession));
    return session;
  });

  ipcMain.handle('repo:open', async (event, wsl = false) => {
    const owner = requireWindow(event);
    if (typeof wsl !== 'boolean' || (wsl && process.platform !== 'win32')) throw new Error('WSL projects are available on Windows.');
    let initialized = false;
    const opened = await recordRepositoryOpen(async () => {
      const defaultPath = wsl ? await defaultWslFolder() : undefined;
      if (owner.isDestroyed()) return null;
      const result = await dialog.showOpenDialog(owner, {
        title: wsl ? 'Open WSL repository' : 'Open Git repository', defaultPath, properties: ['openDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const { repo, initialized: created } = await openOrInitRepository(result.filePaths[0]);
      initialized = created;
      return repo;
    });
    if (!opened || window !== owner) return null;
    const tab = { path: opened.path, name: opened.name, repo: opened };
    const tabs = session.tabs.some(({ path }) => path === opened.path)
      ? session.tabs.map((entry) => entry.path === opened.path ? tab : entry)
      : [...session.tabs, tab];
    cachedDetails = undefined;
    const next = saveSession({ tabs, activePath: opened.path });
    return initialized ? { ...next, initialized: opened.path } : next;
  });

  ipcMain.handle('repo:activate', (event, path: string) => {
    requireWindow(event);
    if (session.activePath === path || !session.tabs.some((tab) => tab.path === path)) return session;
    return saveSession({ ...session, activePath: path });
  });

  ipcMain.handle('repo:move', (event, path: string, index: number) => {
    requireWindow(event);
    const from = session.tabs.findIndex((tab) => tab.path === path);
    if (from === -1 || !Number.isInteger(index)) return session;
    const tabs = session.tabs.filter((tab) => tab.path !== path);
    tabs.splice(Math.max(0, Math.min(index, tabs.length)), 0, session.tabs[from]);
    if (tabs.every((tab, position) => tab === session.tabs[position])) return session;
    return saveSession({ ...session, tabs });
  });

  ipcMain.handle('repo:close', (event, path: string) => {
    requireWindow(event);
    const index = session.tabs.findIndex((tab) => tab.path === path);
    if (index === -1) return session;
    const tabs = session.tabs.filter((tab) => tab.path !== path);
    const activePath = session.activePath === path ? (tabs[index] ?? tabs[index - 1])?.path ?? null : session.activePath;
    if (cachedDetails?.path === path) cachedDetails = undefined;
    searchedCommits.delete(path);
    fileHistories.delete(path);
    if (!remoteRefreshes.get(path)?.pending) remoteRefreshes.delete(path);
    return saveSession({ tabs, activePath });
  });

  ipcMain.handle('repo:details', (event, path: string, id: string, manual?: boolean) => {
    const commit = requireCommit(event, path, id);
    const result = withCommandHistory(manual === true && path, () => getDetails(path, commit));
    cachedDetails = { path, id, result };
    return result;
  });

  ipcMain.handle('repo:copy-commit-sha', (event, path: string, id: string) => {
    clipboard.writeText(requireCommit(event, path, id).id);
  });

  const resetModes: [ResetMode, string][] = [
    ['soft', 'Soft · keep changes staged'], ['mixed', 'Mixed · keep changes unstaged'], ['hard', 'Hard · discard changes…'],
  ];

  ipcMain.handle('repo:commit-menu', async (event, path: string, id: string, branch?: unknown) => {
    const owner = requireWindow(event);
    const commit = requireCommit(event, path, id);
    const repo = requireRepository(event, path);
    const actions: [CommitOperation, string][] = [['revert', 'Revert commit…'], ['cherry-pick', 'Cherry-pick commit…']];
    const editable = await withCommandHistory(false, () => isOnCheckout(path, commit.id)).catch(() => false);
    const copyBranch: MenuItemConstructorOptions[] = typeof branch === 'string' ? [
      { id: 'copy-branch-name', label: 'Copy branch name', click: () => clipboard.writeText(branch) },
      { type: 'separator' },
    ] : [];
    Menu.buildFromTemplate([
      ...copyBranch,
      { id: 'create-branch-from-commit', label: 'Create branch here…', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:create-branch-requested', path, { kind: 'commit', name: commit.id });
      } },
      { id: 'create-tag', label: 'Create tag here…', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:create-tag-requested', path, commit.id);
      } },
      { id: 'edit-commit-message', label: 'Edit commit message…', enabled: editable, click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:edit-commit-message-requested', path, commit.id);
      } },
      { id: 'reset-to-commit', label: 'Reset to this commit', enabled: commit.id !== repo.head, submenu: resetModes.map(([mode, label]) => ({
        id: `reset-${mode}`, label, click: () => {
          if (!owner.isDestroyed()) owner.webContents.send('repo:reset-to-commit-requested', path, commit.id, mode);
        },
      })) },
      { type: 'separator' },
      ...actions.map(([operation, label]): MenuItemConstructorOptions => ({ id: operation, label, click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:commit-operation-requested', path, commit.id, operation);
      } })),
    ]).popup({ window: owner });
  });

  ipcMain.handle('repo:edit-commit-message', (event, path: string, id: string, message: string, branch: string, head: string) => mutate(event, path, async () => {
    const commit = requireCommit(event, path, id);
    if (typeof branch !== 'string' || typeof head !== 'string') throw new Error('Invalid checkout.');
    let error: string | undefined;
    let rewritten: string | undefined;
    try {
      rewritten = await editCommitMessage(path, commit, message, branch, head);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    return { ...await reloadRepository(path), id: rewritten, error };
  }));

  ipcMain.handle('repo:reset-to-commit', (event, path: string, id: string, mode: ResetMode, branch: string, head: string) => mutate(event, path, async () => {
    const commit = requireCommit(event, path, id);
    if (typeof branch !== 'string' || typeof head !== 'string') throw new Error('Invalid checkout.');
    let error: string | undefined;
    try {
      await resetToCommit(path, commit, mode, branch, head);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    return { ...await reloadRepository(path), error };
  }));

  ipcMain.handle('repo:commit-operation', (event, path: string, action: CommitOperationAction) => mutate(event, path, async () => {
    let run: () => Promise<void>;
    if (action?.kind === 'start' && (action.operation === 'revert' || action.operation === 'cherry-pick')) {
      const commit = requireCommit(event, path, action.id);
      run = () => applyCommitOperation(path, action.operation, commit, action.branch, action.head, action.mainline);
    } else if (action?.kind === 'continue' || action?.kind === 'abort') {
      const { kind, pending } = action;
      run = () => finishCommitOperation(path, pending, kind);
    } else {
      throw new Error('Choose a valid commit operation.');
    }
    let error: string | undefined;
    try {
      await run();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    return { ...await reloadRepository(path), error };
  }));

  ipcMain.handle('search:sha', (event, path: string, query: unknown) => {
    requireRepository(event, path);
    if (typeof query !== 'string') throw new Error('Enter a commit SHA.');
    return searchCommits(path, () => findCommitsBySha(path, query));
  });
  ipcMain.handle('search:message', (event, path: string, query: unknown) => {
    const repo = requireRepository(event, path);
    if (typeof query !== 'string') throw new Error('Enter a commit message to search for.');
    return searchCommits(path, () => findCommitsByMessage(repo, query));
  });
  ipcMain.handle('search:files', (event, path: string) => {
    requireRepository(event, path);
    return withCommandHistory(path, () => getTrackedFiles(path));
  });
  ipcMain.handle('search:file-history', async (event, path: string, file: unknown, start?: string) => {
    const repo = requireRepository(event, path);
    if (typeof file !== 'string') throw new Error('Enter a file path relative to this repository.');
    const revision = start === undefined ? repo.head : requireCommit(event, path, start).id;
    const entries = await withCommandHistory(path, () => getFileHistory(repo, file, revision));
    if (session.tabs.some((tab) => tab.path === path)) {
      const files = fileHistories.get(path) ?? new Map<string, Map<string, FileHistoryEntry>>();
      const key = JSON.stringify([file, start]);
      const history = files.get(key) ?? new Map<string, FileHistoryEntry>();
      for (const entry of entries) history.set(entry.commit.id, entry);
      files.set(key, history);
      fileHistories.set(path, files);
    }
    return entries;
  });
  ipcMain.handle('search:file-history-diff', (event, path: string, file: string, id: string, wholeFile?: boolean, start?: string) => {
    const entry = requireFileHistoryEntry(event, path, file, id, start);
    return withCommandHistory(path, () => getDiff(path, entry.commit, entry.file, wholeFile));
  });
  ipcMain.handle('search:file-history-commit-menu', (event, path: string, file: string, id: string, start?: string) => {
    const owner = requireWindow(event);
    const { commit } = requireFileHistoryEntry(event, path, file, id, start);
    Menu.buildFromTemplate([{
      id: 'copy-commit-sha', label: 'Copy commit SHA', click: () => clipboard.writeText(commit.id),
    }]).popup({ window: owner });
  });
  ipcMain.handle('repo:file-menu', (event, path: string, file: unknown, start?: string, local?: { group: ChangeGroup; path: string }, current?: unknown) => {
    const owner = requireWindow(event);
    requireRepository(event, path);
    if (typeof file !== 'string' || !file || file.includes('\0')) throw new Error('Choose a file to view its history.');
    if (start !== undefined) requireCommit(event, path, start);
    // The path the file has now, relative to the repository, for copying.
    const shown = typeof current === 'string' && current && !current.includes('\0') ? current
      : local && typeof local.path === 'string' && local.path ? local.path : file;
    const items: MenuItemConstructorOptions[] = [{ id: 'file-history', label: 'File history', click: () => {
      if (!owner.isDestroyed()) owner.webContents.send('repo:file-history-requested', path, file, start);
    } }, { type: 'separator' }, {
      id: 'copy-file-path', label: 'Copy file path', click: () => clipboard.writeText(shown),
    }, {
      id: 'copy-file-name', label: 'Copy file name', click: () => clipboard.writeText(shown.slice(shown.lastIndexOf('/') + 1)),
    }];
    if (local && (local.group === 'staged' || local.group === 'unstaged') && typeof local.path === 'string') {
      items.push({ type: 'separator' }, { id: 'discard-file', label: 'Discard changes…', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:discard-file-requested', path, local.group, local.path);
      } });
    }
    Menu.buildFromTemplate(items).popup({ window: owner });
  });

  ipcMain.handle('repo:diff', async (event, path: string, id: string, index: number, wholeFile?: boolean) => {
    const commit = requireCommit(event, path, id);
    const cached = cachedDetails?.path === path && cachedDetails?.id === id
      ? cachedDetails.result : withCommandHistory(path, () => getDetails(path, commit));
    const { files } = await cached;
    const file = Number.isInteger(index) ? files[index] : undefined;
    if (!file) throw new Error('The file is outside the selected commit.');
    return withCommandHistory(path, () => getDiff(path, commit, file, wholeFile));
  });

  ipcMain.handle('repo:changes', (event, path: string, manual?: boolean) => {
    requireRepository(event, path);
    return withCommandHistory(manual === true && path, () => getLocalChanges(path));
  });

  ipcMain.handle('repo:local-line-stats', (event, path: string) => {
    requireRepository(event, path);
    return withCommandHistory(false, () => getLocalLineStats(path));
  });

  ipcMain.handle('repo:conflict', (event, path: string, file: string) => {
    requireRepository(event, path);
    return withCommandHistory(path, () => getConflict(path, file));
  });
  ipcMain.handle('repo:resolve-conflict', (event, path: string, file: string, version: string, resolution: ConflictResolution) =>
    mutate(event, path, () => resolveConflict(path, file, version, resolution)));

  ipcMain.handle('repo:local-diff', (event, path: string, group: ChangeGroup, filePath: string, wholeFile?: boolean, automatic?: boolean) => {
    requireRepository(event, path);
    if (group !== 'staged' && group !== 'unstaged') throw new Error('Invalid local change group.');
    return withCommandHistory(automatic === true ? false : path, () => getLocalDiff(path, group, filePath, wholeFile));
  });

  ipcMain.handle('repo:set-staged', (event, path: string, group: ChangeGroup, filePath: string) => mutate(event, path, () => {
    if (group !== 'staged' && group !== 'unstaged') throw new Error('Invalid local change group.');
    return setStaged(path, group, filePath);
  }));

  ipcMain.handle('repo:stage-all', (event, path: string) => mutate(event, path, () => stageAll(path)));
  ipcMain.handle('repo:unstage-all', (event, path: string) => mutate(event, path, () => unstageAll(path)));
  ipcMain.handle('repo:prepare-discard-file', (event, path: string, group: ChangeGroup, file: string) => {
    requireRepository(event, path);
    return withCommandHistory(false, () => prepareDiscardFile(path, group, file));
  });
  ipcMain.handle('repo:discard-file', (event, path: string, target: DiscardFileTarget) =>
    mutate(event, path, () => discardFile(path, target)));
  ipcMain.handle('repo:prepare-discard-all', (event, path: string, group: ChangeGroup) => {
    requireRepository(event, path);
    return withCommandHistory(false, () => prepareDiscardAll(path, group));
  });
  ipcMain.handle('repo:discard-all', (event, path: string, target: DiscardAllTarget) =>
    mutate(event, path, () => discardAll(path, target)));
  ipcMain.handle('repo:discard-hunk', (event, path: string, target: DiscardHunkTarget) =>
    mutate(event, path, () => discardHunk(path, target)));
  ipcMain.handle('repo:stage-hunk', (event, path: string, target: DiscardHunkTarget) =>
    mutate(event, path, () => stageHunk(path, target)));

  ipcMain.handle('repo:commit', (event, path: string, message: string) => mutate(event, path, async () => {
    await createCommit(path, message);
    return reloadRepository(path);
  }));

  ipcMain.handle('repo:generate-commit-message', (event, path: string, agent: unknown) => {
    requireRepository(event, path);
    if (!isCommitAgent(agent)) throw new Error('Choose a supported commit message agent.');
    return withCommandHistory(path, () => generateCommitMessage(path, agent));
  });

  ipcMain.handle('repo:switch-branch', (event, path: string, branch: string, create: boolean, start?: BranchStart) => mutate(event, path, async () => {
    if (typeof create !== 'boolean') throw new Error('Invalid branch action.');
    await switchBranch(path, branch, create, start === undefined ? undefined : branchStartRevision(event, path, start));
    return reloadRepository(path);
  }, start?.kind === 'remote'));

  ipcMain.handle('repo:solo-history', async (event, path: string, branch: string, kind: 'branch' | 'remote') => {
    const repo = requireRepository(event, path);
    if (!repo.refs.some((ref) => ref.kind === kind && ref.name === branch)) throw new Error('This branch is no longer in the repository list.');
    let history: Awaited<ReturnType<typeof getBranchHistory>> | undefined;
    await searchCommits(path, async () => (history = await getBranchHistory(path, kind, branch)).commits);
    return history!;
  });

  ipcMain.handle('repo:branch-menu', (event, path: string, branch: string, kind: 'branch' | 'remote', soloed: unknown) => {
    const owner = requireWindow(event);
    const repo = requireRepository(event, path);
    if (!hasBranch(repo, branch, kind)) throw new Error('This branch is no longer in the repository list.');
    const items: MenuItemConstructorOptions[] = [
      { id: 'copy-branch-name', label: 'Copy branch name', click: () => clipboard.writeText(branch) },
    ];
    if (repo.refs.some((ref) => ref.kind === kind && ref.name === branch)) {
      items.push({ id: 'create-branch-from-branch', label: 'Create branch here…', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:create-branch-requested', path, { kind, name: branch });
      } });
    }
    if (repo.refs.some((ref) => ref.kind === kind && ref.name === branch)) {
      items.push({ id: 'solo-branch', label: soloed === true ? 'Show all branches' : 'Solo branch', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:solo-requested', path, soloed === true ? undefined : { kind, name: branch });
      } });
    }
    if (kind === 'remote') items.push({ id: 'checkout-remote-branch', label: 'Check out branch', click: () => {
      if (!owner.isDestroyed()) owner.webContents.send('repo:checkout-remote-requested', path, branch);
    } });
    if (kind === 'branch') items.push({ id: 'rename-branch', label: 'Rename branch', click: () => {
      if (!owner.isDestroyed()) owner.webContents.send('repo:rename-requested', path, branch);
    } });
    items.push({
      id: kind === 'remote' ? 'delete-remote-branch' : 'delete-local-branch',
      label: kind === 'remote' ? 'Delete remote branch…' : 'Delete branch…',
      enabled: kind === 'remote' || repo.branch !== branch,
      click: () => { if (!owner.isDestroyed()) owner.webContents.send('repo:branch-delete-requested', path, branch, kind); },
    });
    Menu.buildFromTemplate(items).popup({ window: owner });
  });

  ipcMain.handle('repo:bulk-branch-menu', (event, path: string, target: BulkBranchMenuTarget) => {
    const owner = requireWindow(event);
    const repo = requireRepository(event, path);
    const folder = target?.kind === 'folder';
    const deletable = repo.refs.filter((ref) => ref.kind === 'remote' || (ref.kind === 'branch' && ref.name !== repo.branch));
    if (folder && (typeof target.path !== 'string' || !target.path || (target.section !== 'branch' && target.section !== 'remote'))) {
      throw new Error('Invalid branch directory.');
    }
    if (!folder && (target?.kind !== 'selection' || !Array.isArray(target.refs) || target.refs.length < 2)) {
      throw new Error('Select multiple branches.');
    }
    const refs = folder
      ? deletable.filter((ref) => ref.kind === target.section && ref.name.startsWith(`${target.path}/`))
      : deletable.filter((ref) => target.refs.some((entry) => entry && entry.kind === ref.kind && entry.name === ref.name && entry.id === ref.id));
    if (!folder && refs.length !== target.refs.length) throw new Error('A selected branch changed. Review your selection.');
    Menu.buildFromTemplate([{
      id: folder ? 'delete-branch-directory' : 'delete-branches',
      label: folder ? 'Delete directory…' : 'Delete branches…',
      enabled: refs.length > 0,
      click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:branches-delete-requested', path, refs);
      },
    }]).popup({ window: owner });
  });

  ipcMain.handle('repo:remote-branches-menu', (event, path: string) => {
    const owner = requireWindow(event);
    const repo = requireRepository(event, path);
    Menu.buildFromTemplate([{
      id: 'fetch-remote-branches',
      label: 'Fetch',
      enabled: repo.remotes.length > 0 && !mutations.has(path),
      click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:fetch-remote-branches-requested', path);
      },
    }]).popup({ window: owner });
  });

  ipcMain.handle('repo:fetch-remote-branches', (event, path: string) => mutate(event, path, async () => {
    const errors = await fetchRepositoryRemotes(requireRepository(event, path), true);
    return { ...await reloadRepository(path), errors };
  }, true));

  ipcMain.handle('repo:avatars', async (event, path: string, emails: unknown) => {
    const repo = requireRepository(event, path);
    if (!Array.isArray(emails) || emails.length > 200 || !emails.every((email) => typeof email === 'string' && email.length <= 320)) {
      throw new Error('Invalid author list.');
    }
    const slugs = await slugsFor(repo).catch(() => undefined);
    const unique = [...new Set(emails as string[])];
    const images: Record<string, string | null | undefined> = {};
    // A few at a time, so a long history does not flood GitHub.
    for (let index = 0; index < unique.length; index += 4) {
      const batch = unique.slice(index, index + 4);
      const found = await Promise.all(batch.map((email) => avatarFor(email, slugs).catch(() => undefined)));
      batch.forEach((email, position) => { images[email] = found[position]; });
    }
    return images;
  });

  ipcMain.handle('repo:create-tag', (event, path: string, id: string, name: unknown, tagMessage: unknown) => mutate(event, path, async () => {
    const commit = requireCommit(event, path, id);
    if (typeof name !== 'string' || (tagMessage !== undefined && typeof tagMessage !== 'string')) throw new Error('Enter a valid tag name.');
    await createTag(path, name.trim(), commit.id, tagMessage);
    return reloadRepository(path);
  }));

  ipcMain.handle('repo:rename-branch', (event, path: string, branch: string, newName: string) => mutate(event, path, async () => {
    if (!hasBranch(requireRepository(event, path), branch, 'branch')) throw new Error('This branch is no longer in the repository list.');
    await renameBranch(path, branch, newName);
    return reloadRepository(path);
  }));

  ipcMain.handle('repo:delete-local-branch', (event, path: string, branch: string, expectedId: string, force = false) => mutate(event, path, async () => {
    if (typeof force !== 'boolean') throw new Error('Invalid branch deletion option.');
    const ref = requireRepository(event, path).refs.find((ref) => ref.kind === 'branch' && ref.name === branch);
    if (!ref || ref.id !== expectedId) throw new Error('The local branch changed. Review it before trying again.');
    const outcome = await deleteLocalBranch(path, branch, expectedId, force);
    if (outcome === 'unmerged') return { unmerged: true as const };
    return reloadRepository(path);
  }, true));

  ipcMain.handle('repo:remote-branch-target', (event, path: string, branch: string) => {
    if (!hasBranch(requireRepository(event, path), branch, 'remote')) throw new Error('This remote branch is no longer in the repository list.');
    return withCommandHistory(path, () => getRemoteBranchTarget(path, branch));
  });

  ipcMain.handle('repo:checkout-remote-branch', (event, path: string, branch: string) => mutate(event, path, async () => {
    if (!hasBranch(requireRepository(event, path), branch, 'remote')) throw new Error('This remote branch is no longer in the repository list.');
    const checkout = await checkoutRemoteBranch(path, branch);
    return { ...await reloadRepository(path), ...checkout };
  }, true));

  ipcMain.handle('repo:delete-remote-branch', (event, path: string, target: RemoteBranchTarget) => mutate(event, path, async () => {
    if (!target || !hasBranch(requireRepository(event, path), target.trackingName, 'remote')) {
      throw new Error('This remote branch is no longer in the repository list.');
    }
    await deleteRemoteBranch(path, target);
    return reloadRepository(path);
  }, true));

  ipcMain.handle('repo:delete-branches', (event, path: string, branches: BranchDeletion[]) => mutate(event, path, async () => {
    const repo = requireRepository(event, path);
    if (!Array.isArray(branches) || !branches.length) throw new Error('Select branches to delete.');
    const keys = new Set<string>();
    for (const branch of branches) {
      if (!branch || (branch.kind !== 'branch' && branch.kind !== 'remote')) throw new Error('Invalid branch deletion.');
      const name = branch.kind === 'branch' ? branch.name : branch.target?.trackingName;
      const id = branch.kind === 'branch' ? branch.id : branch.target?.id;
      const key = `${branch.kind}:${name}`;
      if (keys.has(key) || !repo.refs.some((ref) => ref.kind === branch.kind && ref.name === name && ref.id === id)
        || (branch.kind === 'branch' && (name === repo.branch || typeof branch.force !== 'boolean'))) {
        throw new Error('A selected branch changed or cannot be deleted. Review your selection.');
      }
      keys.add(key);
    }
    let deleted = 0;
    const unmerged: string[] = [];
    const errors: string[] = [];
    for (const branch of branches) {
      const name = branch.kind === 'branch' ? branch.name : branch.target.trackingName;
      try {
        if (branch.kind === 'remote') await deleteRemoteBranch(path, branch.target);
        else if (await deleteLocalBranch(path, name, branch.id, branch.force) === 'unmerged') {
          unmerged.push(name);
          continue;
        }
        deleted++;
      } catch (reason) {
        errors.push(`${name}: ${reason instanceof Error ? reason.message : String(reason)}`);
      }
    }
    return { ...await reloadRepository(path), deleted, unmerged, errors };
  }, true));

  ipcMain.handle('repo:sync-branch', (event, path: string, action: RemoteAction, branch: string, remote?: string, lease?: string) => mutate(event, path, async () => {
    if (action !== 'pull' && action !== 'push') throw new Error('Invalid remote action.');
    let error: string | undefined;
    let forcePushLease: string | undefined;
    try {
      await syncBranch(path, action, branch, remote, lease);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
      if (action === 'push' && !lease && !remote) forcePushLease = await divergedUpstream(path, branch).catch(() => undefined);
    }
    return { ...await reloadRepository(path), error, forcePushLease };
  }, true));

  ipcMain.handle('repo:pull-request-sources', (event, path: string, manual?: boolean) => {
    const repo = requireRepository(event, path);
    return withCommandHistory(manual === true && path, () => getPullRequestSources(repo));
  });

  ipcMain.handle('repo:merge-branches', (event, path: string, source: string, destination: string, expectedBranch: string, squash = false) => mutate(event, path, async () => {
    const repo = requireRepository(event, path);
    if (typeof squash !== 'boolean' || source === destination || !hasBranch(repo, source, 'branch') || !hasBranch(repo, destination, 'branch')) {
      throw new Error('Choose two different local branches to merge.');
    }
    let error: string | undefined;
    try {
      await mergeBranches(path, source, destination, expectedBranch, squash);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    return { ...await reloadRepository(path), error };
  }));

  ipcMain.handle('repo:abort-merge', (event, path: string, expected: string, squash = false) => mutate(event, path, async () => {
    if (typeof expected !== 'string' || !expected || typeof squash !== 'boolean') throw new Error('Invalid merge state.');
    await abortMerge(path, expected, squash);
    return reloadRepository(path);
  }));

  ipcMain.handle('repo:refresh', async (event, path: string) => {
    const owner = requireWindow(event);
    const previous = requireRepository(event, path);
    if (mutations.has(path)) return;
    refreshRemoteBranches(previous);
    const revision = mutationRevision;
    const [repo, stashes] = await withCommandHistory(false, () => Promise.all([refreshRepository(previous), getStashes(path)]));
    if (owner !== window || mutationRevision !== revision ||
      !session.tabs.some((tab) => tab.path === path && 'repo' in tab && tab.repo === previous)) return;
    if (repo) replaceRepository(repo);
    return { repo, stashes };
  });

  ipcMain.handle('repo:stash-menu', (event, path: string, selector: string, id: string) => {
    const owner = requireWindow(event);
    requireRepository(event, path);
    Menu.buildFromTemplate([
      { id: 'rename-stash', label: 'Edit stash message…', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:rename-stash-requested', path, selector, id);
      } },
      { id: 'remove-stash', label: 'Remove stash', click: () => {
        if (!owner.isDestroyed()) owner.webContents.send('repo:remove-stash-requested', path, selector, id);
      } },
    ]).popup({ window: owner });
  });

  ipcMain.handle('repo:stash-details', (event, path: string, id: string) => {
    requireRepository(event, path);
    return withCommandHistory(path, () => getStashDetails(path, id));
  });

  ipcMain.handle('repo:stash-diff', (event, path: string, id: string, group: StashGroup, index: number, wholeFile?: boolean) => {
    requireRepository(event, path);
    if (group !== 'staged' && group !== 'unstaged' && group !== 'untracked') throw new Error('Invalid stash change group.');
    return withCommandHistory(path, () => getStashDiff(path, id, group, index, wholeFile));
  });

  ipcMain.handle('repo:stash', (event, path: string, action: StashAction) => mutate(event, path, () => {
    if (!action || !['save', 'apply', 'pop', 'drop', 'rename'].includes(action.kind)) {
      throw new Error('Invalid stash action.');
    }
    return updateStashes(path, action);
  }));

  createWindow();
  app.on('activate', () => { if (!window) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
