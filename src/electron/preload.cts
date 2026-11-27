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
};

contextBridge.exposeInMainWorld('titan', titan);
