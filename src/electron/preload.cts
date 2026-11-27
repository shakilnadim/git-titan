import { contextBridge, ipcRenderer } from 'electron';
import type { Titan } from '../shared.js';

const titan: Titan = {
  session: () => ipcRenderer.invoke('repo:session'),
  open: () => ipcRenderer.invoke('repo:open'),
  activate: (path) => ipcRenderer.invoke('repo:activate', path),
  close: (path) => ipcRenderer.invoke('repo:close', path),
  details: (path, id) => ipcRenderer.invoke('repo:details', path, id),
  diff: (path, id, fileIndex) => ipcRenderer.invoke('repo:diff', path, id, fileIndex),
  changes: (path) => ipcRenderer.invoke('repo:changes', path),
  localDiff: (path, group, file) => ipcRenderer.invoke('repo:local-diff', path, group, file),
  setStaged: (path, group, file) => ipcRenderer.invoke('repo:set-staged', path, group, file),
  stageAll: (path) => ipcRenderer.invoke('repo:stage-all', path),
  unstageAll: (path) => ipcRenderer.invoke('repo:unstage-all', path),
  commit: (path, message) => ipcRenderer.invoke('repo:commit', path, message),
  generateCommitMessage: (path, agent) => ipcRenderer.invoke('repo:generate-commit-message', path, agent),
  switchBranch: (path, branch, create) => ipcRenderer.invoke('repo:switch-branch', path, branch, create),
  branchMenu: (path, branch, kind) => ipcRenderer.invoke('repo:branch-menu', path, branch, kind),
  onRenameBranch: (listener) => {
    const handle = (_event: unknown, path: string, branch: string) => listener(path, branch);
    ipcRenderer.on('repo:rename-requested', handle);
    return () => { ipcRenderer.off('repo:rename-requested', handle); };
  },
  renameBranch: (path, branch, newName) => ipcRenderer.invoke('repo:rename-branch', path, branch, newName),
  syncBranch: (path, action, branch, remote) => ipcRenderer.invoke('repo:sync-branch', path, action, branch, remote),
  stashes: (path) => ipcRenderer.invoke('repo:stashes', path),
  stash: (path, action) => ipcRenderer.invoke('repo:stash', path, action),
  stashDetails: (path, id) => ipcRenderer.invoke('repo:stash-details', path, id),
  stashDiff: (path, id, group, index) => ipcRenderer.invoke('repo:stash-diff', path, id, group, index),
};

contextBridge.exposeInMainWorld('titan', titan);
