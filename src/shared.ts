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
  hasOlderCommits: boolean;
};

export type ChangedFile = { status: string; path: string; previousPath?: string };
export type ChangeGroup = 'staged' | 'unstaged';
export type LocalChanges = Record<ChangeGroup, ChangedFile[]>;

export type RepositoryTab = { path: string; name: string } & ({ repo: Repository } | { error: string });
export type TabSession = { tabs: RepositoryTab[]; activePath: string | null };
export type CommitResult = { repo: Repository } | { refreshError: string };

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
  commit: (repository: string, message: string) => Promise<CommitResult>;
};

declare global {
  interface Window { titan: Titan }
}
