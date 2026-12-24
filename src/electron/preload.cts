import { contextBridge, ipcRenderer } from 'electron';
import type { BranchStart, ChangeGroup, CommandEntry, CommitOperation, Ref, ResetMode, SoloTarget, Titan } from '../shared.js';

const titan: Titan = {
  isMac: process.platform === 'darwin',
  supportsWsl: process.platform === 'win32',
  version: process.argv.find((arg) => arg.startsWith('--titan-version='))?.slice('--titan-version='.length) ?? '',
  commandHistory: (path) => ipcRenderer.invoke('commands:history', path),
  clearCommandHistory: (path) => ipcRenderer.invoke('commands:clear', path),
  commandOutput: (path, id) => ipcRenderer.invoke('commands:output', path, id),
  onCommand: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, entry: CommandEntry) => listener(entry);
    ipcRenderer.on('commands:updated', receive);
    return () => ipcRenderer.removeListener('commands:updated', receive);
  },
  session: () => ipcRenderer.invoke('repo:session'),
  open: (wsl) => ipcRenderer.invoke('repo:open', wsl),
  activate: (path) => ipcRenderer.invoke('repo:activate', path),
  close: (path) => ipcRenderer.invoke('repo:close', path),
  moveTab: (path, index) => ipcRenderer.invoke('repo:move', path, index),
  details: (path, id, manual) => ipcRenderer.invoke('repo:details', path, id, manual),
  copyCommitSha: (path, id) => ipcRenderer.invoke('repo:copy-commit-sha', path, id),
  commitMenu: (path, id, branch) => ipcRenderer.invoke('repo:commit-menu', path, id, branch),
  onCommitOperation: (listener) => {
    const handle = (_event: unknown, path: string, id: string, operation: CommitOperation) => listener(path, id, operation);
    ipcRenderer.on('repo:commit-operation-requested', handle);
    return () => { ipcRenderer.off('repo:commit-operation-requested', handle); };
  },
  commitOperation: (path, action) => ipcRenderer.invoke('repo:commit-operation', path, action),
  onCreateTag: (listener) => {
    const handle = (_event: unknown, path: string, id: string) => listener(path, id);
    ipcRenderer.on('repo:create-tag-requested', handle);
    return () => { ipcRenderer.off('repo:create-tag-requested', handle); };
  },
  avatars: (path, emails) => ipcRenderer.invoke('repo:avatars', path, emails),
  onAvatarChange: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, email: string, image: string) => listener(email, image);
    ipcRenderer.on('avatars:updated', receive);
    return () => ipcRenderer.removeListener('avatars:updated', receive);
  },
  createTag: (path, id, name, message) => ipcRenderer.invoke('repo:create-tag', path, id, name, message),
  onEditCommitMessage: (listener) => {
    const handle = (_event: unknown, path: string, id: string) => listener(path, id);
    ipcRenderer.on('repo:edit-commit-message-requested', handle);
    return () => { ipcRenderer.off('repo:edit-commit-message-requested', handle); };
  },
  editCommitMessage: (path, id, message, branch, head) => ipcRenderer.invoke('repo:edit-commit-message', path, id, message, branch, head),
  onResetToCommit: (listener) => {
    const handle = (_event: unknown, path: string, id: string, mode: ResetMode) => listener(path, id, mode);
    ipcRenderer.on('repo:reset-to-commit-requested', handle);
    return () => { ipcRenderer.off('repo:reset-to-commit-requested', handle); };
  },
  resetToCommit: (path, id, mode, branch, head) => ipcRenderer.invoke('repo:reset-to-commit', path, id, mode, branch, head),
  findCommitsBySha: (path, query) => ipcRenderer.invoke('search:sha', path, query),
  findCommitsByMessage: (path, query) => ipcRenderer.invoke('search:message', path, query),
  trackedFiles: (path) => ipcRenderer.invoke('search:files', path),
  fileHistory: (path, file, start) => ipcRenderer.invoke('search:file-history', path, file, start),
  fileHistoryDiff: (path, file, id, wholeFile, start) => ipcRenderer.invoke('search:file-history-diff', path, file, id, wholeFile, start),
  fileHistoryCommitMenu: (path, file, id, start) => ipcRenderer.invoke('search:file-history-commit-menu', path, file, id, start),
  fileMenu: (path, file, start, local, current) => ipcRenderer.invoke('repo:file-menu', path, file, start, local, current),
  onFileHistory: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, path: string, file: string, start?: string) => listener(path, file, start);
    ipcRenderer.on('repo:file-history-requested', receive);
    return () => ipcRenderer.removeListener('repo:file-history-requested', receive);
  },
  onDiscardFile: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, path: string, group: ChangeGroup, file: string) => listener(path, group, file);
    ipcRenderer.on('repo:discard-file-requested', receive);
    return () => ipcRenderer.removeListener('repo:discard-file-requested', receive);
  },
  prepareDiscardFile: (path, group, file) => ipcRenderer.invoke('repo:prepare-discard-file', path, group, file),
  discardFile: (path, target) => ipcRenderer.invoke('repo:discard-file', path, target),
  discardHunk: (path, target) => ipcRenderer.invoke('repo:discard-hunk', path, target),
  prepareDiscardAll: (path, group) => ipcRenderer.invoke('repo:prepare-discard-all', path, group),
  discardAll: (path, target) => ipcRenderer.invoke('repo:discard-all', path, target),
  stageHunk: (path, target) => ipcRenderer.invoke('repo:stage-hunk', path, target),
  diff: (path, id, fileIndex, wholeFile) => ipcRenderer.invoke('repo:diff', path, id, fileIndex, wholeFile),
  changes: (path, manual) => ipcRenderer.invoke('repo:changes', path, manual),
  localLineStats: (path) => ipcRenderer.invoke('repo:local-line-stats', path),
  conflict: (path, file) => ipcRenderer.invoke('repo:conflict', path, file),
  resolveConflict: (path, file, version, resolution) => ipcRenderer.invoke('repo:resolve-conflict', path, file, version, resolution),
  localDiff: (path, group, file, wholeFile, automatic) => ipcRenderer.invoke('repo:local-diff', path, group, file, wholeFile, automatic),
  setStaged: (path, group, file) => ipcRenderer.invoke('repo:set-staged', path, group, file),
  stageAll: (path) => ipcRenderer.invoke('repo:stage-all', path),
  unstageAll: (path) => ipcRenderer.invoke('repo:unstage-all', path),
  commit: (path, message) => ipcRenderer.invoke('repo:commit', path, message),
  generateCommitMessage: (path, agent) => ipcRenderer.invoke('repo:generate-commit-message', path, agent),
  switchBranch: (path, branch, create, start) => ipcRenderer.invoke('repo:switch-branch', path, branch, create, start),
  onCreateBranchFrom: (listener) => {
    const handle = (_event: unknown, path: string, start: BranchStart) => listener(path, start);
    ipcRenderer.on('repo:create-branch-requested', handle);
    return () => { ipcRenderer.off('repo:create-branch-requested', handle); };
  },
  branchMenu: (path, branch, kind, soloed) => ipcRenderer.invoke('repo:branch-menu', path, branch, kind, soloed),
  bulkBranchMenu: (path, target) => ipcRenderer.invoke('repo:bulk-branch-menu', path, target),
  remoteBranchesMenu: (path) => ipcRenderer.invoke('repo:remote-branches-menu', path),
  onFetchRemoteBranches: (listener) => {
    const handle = (_event: unknown, path: string) => listener(path);
    ipcRenderer.on('repo:fetch-remote-branches-requested', handle);
    return () => { ipcRenderer.off('repo:fetch-remote-branches-requested', handle); };
  },
  fetchRemoteBranches: (path) => ipcRenderer.invoke('repo:fetch-remote-branches', path),
  soloHistory: (path, branch, kind) => ipcRenderer.invoke('repo:solo-history', path, branch, kind),
  onSolo: (listener) => {
    const handle = (_event: unknown, path: string, target?: SoloTarget) => listener(path, target);
    ipcRenderer.on('repo:solo-requested', handle);
    return () => { ipcRenderer.off('repo:solo-requested', handle); };
  },
  onRenameBranch: (listener) => {
    const handle = (_event: unknown, path: string, branch: string) => listener(path, branch);
    ipcRenderer.on('repo:rename-requested', handle);
    return () => { ipcRenderer.off('repo:rename-requested', handle); };
  },
  onDeleteBranch: (listener) => {
    const handle = (_event: unknown, path: string, branch: string, kind: 'branch' | 'remote') => listener(path, branch, kind);
    ipcRenderer.on('repo:branch-delete-requested', handle);
    return () => { ipcRenderer.off('repo:branch-delete-requested', handle); };
  },
  onDeleteBranches: (listener) => {
    const handle = (_event: unknown, path: string, refs: Ref[]) => listener(path, refs);
    ipcRenderer.on('repo:branches-delete-requested', handle);
    return () => { ipcRenderer.off('repo:branches-delete-requested', handle); };
  },
  onCheckoutRemoteBranch: (listener) => {
    const handle = (_event: unknown, path: string, branch: string) => listener(path, branch);
    ipcRenderer.on('repo:checkout-remote-requested', handle);
    return () => { ipcRenderer.off('repo:checkout-remote-requested', handle); };
  },
  checkoutRemoteBranch: (path, branch) => ipcRenderer.invoke('repo:checkout-remote-branch', path, branch),
  deleteLocalBranch: (path, branch, id, force) => ipcRenderer.invoke('repo:delete-local-branch', path, branch, id, force),
  remoteBranchTarget: (path, branch) => ipcRenderer.invoke('repo:remote-branch-target', path, branch),
  deleteRemoteBranch: (path, target) => ipcRenderer.invoke('repo:delete-remote-branch', path, target),
  deleteBranches: (path, branches) => ipcRenderer.invoke('repo:delete-branches', path, branches),
  renameBranch: (path, branch, newName) => ipcRenderer.invoke('repo:rename-branch', path, branch, newName),
  mergeBranches: (path, source, destination, expectedBranch, squash) => ipcRenderer.invoke('repo:merge-branches', path, source, destination, expectedBranch, squash),
  abortMerge: (path, expected, squash) => ipcRenderer.invoke('repo:abort-merge', path, expected, squash),
  pullRequestSources: (path, manual) => ipcRenderer.invoke('repo:pull-request-sources', path, manual),
  syncBranch: (path, action, branch, remote, lease) => ipcRenderer.invoke('repo:sync-branch', path, action, branch, remote, lease),
  refresh: (path) => ipcRenderer.invoke('repo:refresh', path),
  stashMenu: (path, selector, id) => ipcRenderer.invoke('repo:stash-menu', path, selector, id),
  onRemoveStash: (listener) => {
    const handle = (_event: unknown, path: string, selector: string, id: string) => listener(path, selector, id);
    ipcRenderer.on('repo:remove-stash-requested', handle);
    return () => { ipcRenderer.off('repo:remove-stash-requested', handle); };
  },
  onRenameStash: (listener) => {
    const handle = (_event: unknown, path: string, selector: string, id: string) => listener(path, selector, id);
    ipcRenderer.on('repo:rename-stash-requested', handle);
    return () => { ipcRenderer.off('repo:rename-stash-requested', handle); };
  },
  stash: (path, action) => ipcRenderer.invoke('repo:stash', path, action),
  stashDetails: (path, id) => ipcRenderer.invoke('repo:stash-details', path, id),
  stashDiff: (path, id, group, index, wholeFile) => ipcRenderer.invoke('repo:stash-diff', path, id, group, index, wholeFile),
};

contextBridge.exposeInMainWorld('titan', titan);
