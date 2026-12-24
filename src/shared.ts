export type TextDiffHunk = { start: number; end: number; header: string; text: string };
export type FileDiff = string | { before?: string; after?: string } | { text: string; hunks: TextDiffHunk[] };

export type Commit = {
  id: string;
  parents: string[];
  author: string;
  email?: string;
  date: string;
  subject: string;
  squashSource?: string;
  squashSourceId?: string;
};

export type Ref = {
  name: string;
  id: string;
  kind: 'branch' | 'remote' | 'tag';
  // Local branches with an upstream: commits ahead of and behind it, or gone when its tracking ref no longer exists.
  tracking?: { ahead: number; behind: number } | 'gone';
};

export type Repository = {
  path: string;
  name: string;
  wslDistro?: string;
  branch: string;
  head: string;
  commits: Commit[];
  refs: Ref[];
  remotes: string[];
  upstream?: { remote: string; ref: string };
  hasOlderCommits: boolean;
};

export type ChangedFile = { status: string; path: string; previousPath?: string };
export type FileHistoryEntry = { commit: Commit; file: ChangedFile };
export type ChangeGroup = 'staged' | 'unstaged';
export type DiscardFileTarget = { group: ChangeGroup; file: ChangedFile; version: string };
export type DiscardAllTarget = { group: ChangeGroup; files: ChangedFile[]; version: string };
export type DiscardHunkTarget = { group: ChangeGroup; path: string; hunk: string; lineOffsets?: number[] };
export type CommitOperation = 'revert' | 'cherry-pick';
export type ResetMode = 'soft' | 'mixed' | 'hard';
export type PendingCommitOperation = { operation: CommitOperation; id: string };
export type CommitOperationAction = { kind: 'start'; operation: CommitOperation; id: string; branch: string; head: string; mainline?: number }
  | { kind: 'continue' | 'abort'; pending: PendingCommitOperation };
export type LocalChanges = Record<ChangeGroup, ChangedFile[]> & { mergeHead?: string; squashSource?: string; commitOperation?: PendingCommitOperation };
export type LocalLineStats = { added: number; removed: number };
export type PullRequestSource = { commitId: string; sourceCommitId?: string; branch: string; number: number; repository: string };
export type ConflictSide = { id: string; text?: string };
export type ConflictDetails = { version: string; markerSize: number; current?: ConflictSide; incoming?: ConflictSide; workingText?: string };
export type ConflictResolution = { kind: 'current' | 'incoming' | 'working' }
  | { kind: 'edit'; text: string; original: string };

export type RepositoryTab = { path: string; name: string } & ({ repo: Repository } | { error: string });
export type TabSession = { tabs: RepositoryTab[]; activePath: string | null };
export type RepositoryUpdate = { repo: Repository } | { refreshError: string };
export type RemoteAction = 'pull' | 'push';
export type SoloTarget = { kind: 'branch' | 'remote'; name: string };
export type SoloHistory = { commits: Commit[]; hasOlderCommits: boolean };
export type BranchStart = { kind: 'commit' | 'branch' | 'remote'; name: string };
export type RemoteBranchTarget = { trackingName: string; remote: string; ref: string; id: string };
export type BranchDeletion = { kind: 'branch'; name: string; id: string; force: boolean } | { kind: 'remote'; target: RemoteBranchTarget };
export type BulkBranchMenuTarget = { kind: 'selection'; refs: Ref[] } | { kind: 'folder'; section: 'branch' | 'remote'; path: string };
export type BranchDeletionResult = RepositoryUpdate & { deleted: number; unmerged: string[]; errors: string[] };
export type CommitAgent = 'codex' | 'claude' | 'copilot';
export type CommitDraft = { title: string; description: string };
export type StashEntry = { selector: string; id: string; summary: string; base: string; date: string };
export type StashGroup = ChangeGroup | 'untracked';
export type StashDetails = Record<StashGroup, ChangedFile[]>;
export type StashAction = { kind: 'save'; message: string; includeUntracked: boolean }
  | { kind: 'apply' | 'pop' | 'drop'; selector: string; id: string }
  | { kind: 'rename'; selector: string; id: string; message: string };
export type StashUpdate = { stashes: StashEntry[]; error?: string; feedback?: string };

export type CommitDetails = {
  message: string;
  files: ChangedFile[];
};

export type CommandEntry = {
  id: number;
  repository: string | null;
  executable: string;
  args: string[];
  cwd?: string;
  startedAt: number;
  status?: number | string;
};

export type CommandOutput = { stdout: string; stderr: string };

export type Titan = {
  isMac: boolean;
  supportsWsl: boolean;
  version: string;
  commandHistory: (repository: string | null) => Promise<CommandEntry[]>;
  clearCommandHistory: (repository: string | null) => Promise<number>;
  commandOutput: (repository: string | null, id: number) => Promise<CommandOutput | undefined>;
  onCommand: (listener: (entry: CommandEntry) => void) => () => void;
  session: () => Promise<TabSession>;
  // initialized names the folder when opening it created a new repository.
  open: (wsl?: boolean) => Promise<(TabSession & { initialized?: string }) | null>;
  activate: (path: string) => Promise<TabSession>;
  close: (path: string) => Promise<TabSession>;
  moveTab: (path: string, index: number) => Promise<TabSession>;
  details: (repository: string, id: string, manual?: boolean) => Promise<CommitDetails>;
  copyCommitSha: (repository: string, id: string) => Promise<void>;
  // branch names the history badge or source label the menu was opened from, if any.
  commitMenu: (repository: string, id: string, branch?: string) => Promise<void>;
  onCommitOperation: (listener: (repository: string, id: string, operation: CommitOperation) => void) => () => void;
  commitOperation: (repository: string, action: CommitOperationAction) => Promise<RepositoryUpdate & { error?: string }>;
  onCreateTag: (listener: (repository: string, id: string) => void) => () => void;
  createTag: (repository: string, id: string, name: string, message?: string) => Promise<RepositoryUpdate>;
  // Author pictures by email: a data URL, null when there is none, or undefined on a recoverable failure.
  avatars: (repository: string, emails: string[]) => Promise<Record<string, string | null | undefined>>;
  // A background check found a new picture for this author.
  onAvatarChange: (listener: (email: string, image: string) => void) => () => void;
  onEditCommitMessage: (listener: (repository: string, id: string) => void) => () => void;
  editCommitMessage: (repository: string, id: string, message: string, branch: string, head: string) => Promise<RepositoryUpdate & { id?: string; error?: string }>;
  onResetToCommit: (listener: (repository: string, id: string, mode: ResetMode) => void) => () => void;
  resetToCommit: (repository: string, id: string, mode: ResetMode, branch: string, head: string) => Promise<RepositoryUpdate & { error?: string }>;
  findCommitsBySha: (repository: string, query: string) => Promise<Commit[]>;
  findCommitsByMessage: (repository: string, query: string) => Promise<Commit[]>;
  trackedFiles: (repository: string) => Promise<string[]>;
  fileHistory: (repository: string, file: string, start?: string) => Promise<FileHistoryEntry[]>;
  fileHistoryDiff: (repository: string, file: string, commitId: string, wholeFile?: boolean, start?: string) => Promise<FileDiff>;
  fileHistoryCommitMenu: (repository: string, file: string, commitId: string, start?: string) => Promise<void>;
  fileMenu: (repository: string, file: string, start?: string, local?: { group: ChangeGroup; path: string }, current?: string) => Promise<void>;
  onFileHistory: (listener: (repository: string, file: string, start?: string) => void) => () => void;
  onDiscardFile: (listener: (repository: string, group: ChangeGroup, file: string) => void) => () => void;
  prepareDiscardFile: (repository: string, group: ChangeGroup, file: string) => Promise<DiscardFileTarget>;
  discardFile: (repository: string, target: DiscardFileTarget) => Promise<void>;
  discardHunk: (repository: string, target: DiscardHunkTarget) => Promise<void>;
  prepareDiscardAll: (repository: string, group: ChangeGroup) => Promise<DiscardAllTarget>;
  discardAll: (repository: string, target: DiscardAllTarget) => Promise<void>;
  stageHunk: (repository: string, target: DiscardHunkTarget) => Promise<void>;
  diff: (repository: string, id: string, fileIndex: number, wholeFile?: boolean) => Promise<FileDiff>;
  changes: (repository: string, manual?: boolean) => Promise<LocalChanges>;
  localLineStats: (repository: string) => Promise<LocalLineStats>;
  conflict: (repository: string, path: string) => Promise<ConflictDetails>;
  resolveConflict: (repository: string, path: string, version: string, resolution: ConflictResolution) => Promise<void>;
  localDiff: (repository: string, group: ChangeGroup, path: string, wholeFile?: boolean, automatic?: boolean) => Promise<FileDiff>;
  setStaged: (repository: string, group: ChangeGroup, path: string) => Promise<void>;
  stageAll: (repository: string) => Promise<void>;
  unstageAll: (repository: string) => Promise<void>;
  commit: (repository: string, message: string) => Promise<RepositoryUpdate>;
  generateCommitMessage: (repository: string, agent: CommitAgent) => Promise<CommitDraft>;
  switchBranch: (repository: string, branch: string, create: boolean, start?: BranchStart) => Promise<RepositoryUpdate>;
  onCreateBranchFrom: (listener: (repository: string, start: BranchStart) => void) => () => void;
  branchMenu: (repository: string, branch: string, kind: 'branch' | 'remote', soloed: boolean) => Promise<void>;
  bulkBranchMenu: (repository: string, target: BulkBranchMenuTarget) => Promise<void>;
  remoteBranchesMenu: (repository: string) => Promise<void>;
  onFetchRemoteBranches: (listener: (repository: string) => void) => () => void;
  fetchRemoteBranches: (repository: string) => Promise<RepositoryUpdate & { errors: string[] }>;
  soloHistory: (repository: string, branch: string, kind: 'branch' | 'remote') => Promise<SoloHistory>;
  onSolo: (listener: (repository: string, target?: SoloTarget) => void) => () => void;
  onRenameBranch: (listener: (repository: string, branch: string) => void) => () => void;
  onDeleteBranch: (listener: (repository: string, branch: string, kind: 'branch' | 'remote') => void) => () => void;
  onDeleteBranches: (listener: (repository: string, refs: Ref[]) => void) => () => void;
  onCheckoutRemoteBranch: (listener: (repository: string, branch: string) => void) => () => void;
  checkoutRemoteBranch: (repository: string, branch: string) => Promise<RepositoryUpdate & { branch: string; created: boolean }>;
  deleteLocalBranch: (repository: string, branch: string, expectedId: string, force: boolean) => Promise<RepositoryUpdate | { unmerged: true }>;
  remoteBranchTarget: (repository: string, branch: string) => Promise<RemoteBranchTarget>;
  deleteRemoteBranch: (repository: string, target: RemoteBranchTarget) => Promise<RepositoryUpdate>;
  deleteBranches: (repository: string, branches: BranchDeletion[]) => Promise<BranchDeletionResult>;
  renameBranch: (repository: string, branch: string, newName: string) => Promise<RepositoryUpdate>;
  mergeBranches: (repository: string, source: string, destination: string, expectedBranch: string, squash?: boolean) => Promise<RepositoryUpdate & { error?: string }>;
  abortMerge: (repository: string, expected: string, squash?: boolean) => Promise<RepositoryUpdate>;
  pullRequestSources: (repository: string, manual?: boolean) => Promise<PullRequestSource[]>;
  syncBranch: (repository: string, action: RemoteAction, branch: string, remote?: string, lease?: string) => Promise<RepositoryUpdate & { error?: string; forcePushLease?: string }>;
  refresh: (repository: string) => Promise<{ repo?: Repository; stashes: StashEntry[] } | undefined>;
  stashMenu: (repository: string, selector: string, id: string) => Promise<void>;
  onRemoveStash: (listener: (repository: string, selector: string, id: string) => void) => () => void;
  onRenameStash: (listener: (repository: string, selector: string, id: string) => void) => () => void;
  stash: (repository: string, action: StashAction) => Promise<StashUpdate>;
  stashDetails: (repository: string, id: string) => Promise<StashDetails>;
  stashDiff: (repository: string, id: string, group: StashGroup, index: number, wholeFile?: boolean) => Promise<FileDiff>;
};

declare global {
  interface Window { titan: Titan }
}
