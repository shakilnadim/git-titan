export type Commit = {
  id: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
};

export type Ref = {
  name: string;
  id: string;
  kind: 'branch' | 'remote' | 'tag';
};

export type Repository = {
  path: string;
  name: string;
  branch: string;
  head: string;
  commits: Commit[];
  refs: Ref[];
  remotes: string[];
  upstream?: { remote: string; ref: string };
  hasOlderCommits: boolean;
};

export type ChangedFile = { status: string; path: string; previousPath?: string };
export type ChangeGroup = 'staged' | 'unstaged';
export type LocalChanges = Record<ChangeGroup, ChangedFile[]>;

export type RepositoryTab = { path: string; name: string } & ({ repo: Repository } | { error: string });
export type TabSession = { tabs: RepositoryTab[]; activePath: string | null };
export type RepositoryUpdate = { repo: Repository } | { refreshError: string };
export type RemoteAction = 'pull' | 'push';
export type CommitAgent = 'codex' | 'claude' | 'copilot';
export type CommitDraft = { title: string; description: string };
export type StashEntry = { selector: string; id: string; summary: string };
export type StashGroup = ChangeGroup | 'untracked';
export type StashDetails = Record<StashGroup, ChangedFile[]>;
export type StashAction = { kind: 'save'; message: string; includeUntracked: boolean }
  | { kind: 'apply' | 'pop'; selector: string; id: string };
export type StashUpdate = { stashes: StashEntry[]; error?: string; feedback?: string };

export type CommitDetails = {
  message: string;
  files: ChangedFile[];
};

export type Titan = {
  session: () => Promise<TabSession>;
  open: () => Promise<TabSession | null>;
  activate: (path: string) => Promise<TabSession>;
  close: (path: string) => Promise<TabSession>;
  details: (repository: string, id: string) => Promise<CommitDetails>;
  diff: (repository: string, id: string, fileIndex: number) => Promise<string>;
  changes: (repository: string) => Promise<LocalChanges>;
  localDiff: (repository: string, group: ChangeGroup, path: string) => Promise<string>;
  setStaged: (repository: string, group: ChangeGroup, path: string) => Promise<void>;
  stageAll: (repository: string) => Promise<void>;
  unstageAll: (repository: string) => Promise<void>;
  commit: (repository: string, message: string) => Promise<RepositoryUpdate>;
  generateCommitMessage: (repository: string, agent: CommitAgent) => Promise<CommitDraft>;
  switchBranch: (repository: string, branch: string, create: boolean) => Promise<RepositoryUpdate>;
  branchMenu: (repository: string, branch: string, kind: 'branch' | 'remote') => Promise<void>;
  onRenameBranch: (listener: (repository: string, branch: string) => void) => () => void;
  renameBranch: (repository: string, branch: string, newName: string) => Promise<RepositoryUpdate>;
  syncBranch: (repository: string, action: RemoteAction, branch: string, remote?: string) => Promise<RepositoryUpdate & { error?: string }>;
  stashes: (repository: string) => Promise<StashEntry[]>;
  stash: (repository: string, action: StashAction) => Promise<StashUpdate>;
  stashDetails: (repository: string, id: string) => Promise<StashDetails>;
  stashDiff: (repository: string, id: string, group: StashGroup, index: number) => Promise<string>;
};

declare global {
  interface Window { titan: Titan }
}
