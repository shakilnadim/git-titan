import { app, BrowserWindow, dialog, ipcMain, net, protocol, type IpcMainInvokeEvent } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCommit, getDetails, getDiff, getLocalChanges, getLocalDiff, openRepository, setStaged, stageAll, unstageAll } from './git.cjs';
import type { ChangeGroup, CommitDetails, CommitResult, RepositoryTab, TabSession } from '../shared.js';

const page = 'titan://app/index.html';
const dist = join(__dirname, '../../dist');
let window: BrowserWindow | null = null;
let session: TabSession = { tabs: [], activePath: null };
let restoring: Promise<void> | undefined;
let cachedDetails: { path: string; id: string; result: Promise<CommitDetails> } | undefined;
const mutations = new Set<string>();

protocol.registerSchemesAsPrivileged([{ scheme: 'titan', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

function requireWindow(event: IpcMainInvokeEvent) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== page) {
    throw new Error('This action is available only in the Git Titan window.');
  }
  return window;
}

function requireCommit(event: IpcMainInvokeEvent, path: string, id: string) {
  const commit = requireRepository(event, path).commits.find((entry) => entry.id === id);
  if (!commit) throw new Error('The commit is outside the loaded repository history.');
  return commit;
}

function requireRepository(event: IpcMainInvokeEvent, path: string) {
  requireWindow(event);
  const tab = session.tabs.find((entry) => entry.path === path);
  if (!tab || !('repo' in tab)) throw new Error('Open a repository to use this action.');
  return tab.repo;
}

async function mutate<T>(event: IpcMainInvokeEvent, path: string, operation: () => Promise<T>) {
  requireRepository(event, path);
  if (mutations.has(path)) throw new Error('Another Git operation is running for this repository.');
  mutations.add(path);
  try {
    return await operation();
  } finally {
    mutations.delete(path);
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
    backgroundColor: '#101317', autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window = next;
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  next.webContents.on('will-navigate', (event) => event.preventDefault());
  next.on('closed', () => {
    window = null;
    cachedDetails = undefined;
  });
  void next.loadURL(page);
}

app.whenReady().then(() => {
  protocol.handle('titan', (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || !/^\/(?:index\.html|assets\/[\w.-]+)$/.test(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    return net.fetch(pathToFileURL(join(dist, url.pathname.slice(1))).href);
  });

  ipcMain.handle('repo:session', async (event) => {
    requireWindow(event);
    await (restoring ??= restoreSession());
    return session;
  });

  ipcMain.handle('repo:open', async (event) => {
    const owner = requireWindow(event);
    const result = await dialog.showOpenDialog(owner, { title: 'Open Git repository', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const opened = await openRepository(result.filePaths[0]);
    if (window !== owner) return null;
    const tab = { path: opened.path, name: opened.name, repo: opened };
    const tabs = session.tabs.some(({ path }) => path === opened.path)
      ? session.tabs.map((entry) => entry.path === opened.path ? tab : entry)
      : [...session.tabs, tab];
    cachedDetails = undefined;
    return saveSession({ tabs, activePath: opened.path });
  });

  ipcMain.handle('repo:activate', (event, path: string) => {
    requireWindow(event);
    if (session.activePath === path || !session.tabs.some((tab) => tab.path === path)) return session;
    return saveSession({ ...session, activePath: path });
  });

  ipcMain.handle('repo:close', (event, path: string) => {
    requireWindow(event);
    const index = session.tabs.findIndex((tab) => tab.path === path);
    if (index === -1) return session;
    const tabs = session.tabs.filter((tab) => tab.path !== path);
    const activePath = session.activePath === path ? (tabs[index] ?? tabs[index - 1])?.path ?? null : session.activePath;
    if (cachedDetails?.path === path) cachedDetails = undefined;
    return saveSession({ tabs, activePath });
  });

  ipcMain.handle('repo:details', (event, path: string, id: string) => {
    const commit = requireCommit(event, path, id);
    const result = getDetails(path, commit);
    cachedDetails = { path, id, result };
    return result;
  });

  ipcMain.handle('repo:diff', async (event, path: string, id: string, index: number) => {
    const commit = requireCommit(event, path, id);
    const cached = cachedDetails?.path === path && cachedDetails?.id === id ? cachedDetails.result : getDetails(path, commit);
    const { files } = await cached;
    const file = Number.isInteger(index) ? files[index] : undefined;
    if (!file) throw new Error('The file is outside the selected commit.');
    return getDiff(path, commit, file);
  });

  ipcMain.handle('repo:changes', (event, path: string) => {
    requireRepository(event, path);
    return getLocalChanges(path);
  });

  ipcMain.handle('repo:local-diff', (event, path: string, group: ChangeGroup, filePath: string) => {
    requireRepository(event, path);
    if (group !== 'staged' && group !== 'unstaged') throw new Error('Invalid local change group.');
    return getLocalDiff(path, group, filePath);
  });

  ipcMain.handle('repo:set-staged', (event, path: string, group: ChangeGroup, filePath: string) => mutate(event, path, () => {
    if (group !== 'staged' && group !== 'unstaged') throw new Error('Invalid local change group.');
    return setStaged(path, group, filePath);
  }));

  ipcMain.handle('repo:stage-all', (event, path: string) => mutate(event, path, () => stageAll(path)));
  ipcMain.handle('repo:unstage-all', (event, path: string) => mutate(event, path, () => unstageAll(path)));

  ipcMain.handle('repo:commit', (event, path: string, message: string) => mutate(event, path, async (): Promise<CommitResult> => {
    await createCommit(path, message);
    try {
      const repo = await openRepository(path);
      session = { ...session, tabs: session.tabs.map((tab) => tab.path === path ? { ...tab, repo } : tab) };
      if (cachedDetails?.path === path) cachedDetails = undefined;
      return { repo };
    } catch (error) {
      return { refreshError: error instanceof Error ? error.message : String(error) };
    }
  }));

  createWindow();
  app.on('activate', () => { if (!window) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
