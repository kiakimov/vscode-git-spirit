// Shared between the extension host and the webview. No imports from vscode here.

export interface Segment {
  /** Lane at the top edge (for top half) or at the center (for bottom half). */
  a: number;
  /** Lane at the center (top half) or at the bottom edge (bottom half). */
  b: number;
  color: number;
}

/** A long edge drawn as a short fading stub instead of holding a lane open. */
export interface Stub {
  /** The commit at the other end. */
  to: string;
  color: number;
}

export interface GraphRow {
  lane: number;
  color: number;
  top: Segment[];
  bottom: Segment[];
  /** Hidden edges leaving this commit for a far-away parent. */
  down?: Stub[];
  /** Hidden edges arriving from far-away children. */
  up?: Stub[];
  /** Number of lanes this row needs to draw. */
  width: number;
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  authorTime: number;
  subject: string;
  /** The message below the subject, when it says more than the subject; at most 2000 characters. */
  description?: string;
}

export interface LogRow extends Commit {
  graph: GraphRow;
}

export type RefKind = 'head' | 'local' | 'remote' | 'tag';

export interface Ref {
  name: string;        // short name: master, origin/master, v1.0
  full: string;        // refs/heads/master
  kind: RefKind;
  hash: string;        // commit the ref points at (tags peeled)
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** The upstream branch was deleted on the remote. */
  gone?: boolean;
  current?: boolean;
  /** A local branch with no upstream, in a repository with remote branches: how many of its commits no remote-tracking branch has. */
  unpublished?: number;
}

export type Palette = 'metro' | 'atom';

/** What each commit row of the log shows: one choice for every log tab of the workspace. */
export interface LogViewOptions {
  showHash: boolean;
  /** Author and date on a small line under each commit subject. */
  showMeta: boolean;
  /** The commit's description, when it has one, on a small line under its subject. */
  showBody: boolean;
}

export type OperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am' | 'conflicts';

export interface Conflict {
  path: string;
  /** Two-letter `git status` code: UU, AA, DU, UD, AU, UA, DD. */
  code: string;
}

/** A merge, rebase, cherry-pick or revert that stopped half-way. */
export interface Operation {
  kind: OperationKind;
  /** What "ours" means right now, e.g. "main" or "onto 1a2b3c4". */
  ours: string;
  /** What "theirs" means right now, e.g. "feature/login" or "a1b2c3d Fix login". */
  theirs: string;
  conflicts: Conflict[];
  /** Rebase progress, e.g. 2 of 5. */
  step?: number;
  total?: number;
}

/** One line per repository, for the repository list and the switcher. */
export interface RepoSummary {
  root: string;
  name: string;
  branch: string; // '' when detached
  head: string;
  ahead: number;
  behind: number;
  operation?: OperationKind;
  conflicts: number;
  /** It has files not committed yet (staged, unstaged or untracked). */
  dirty: boolean;
  /** Its branch has no upstream: how many of its commits no remote-tracking branch has. */
  unpublished?: number;
  /** The colour picked for its name in the repository list: an index into the view's repository palette. */
  color?: number;
}

/** Which page of a repository's website Open on Remote shows. */
export type RemotePage = 'home' | 'pullRequests' | 'actions';

export interface RepoState {
  root: string;
  head: string;            // commit hash or ''
  branch: string;          // current branch or '' when detached
  refs: Ref[];
  favorites: string[];     // full ref names
  me: string;
  operation?: Operation;
  worktrees: Worktree[];
  /** Files not committed yet: staged, and unstaged or untracked. */
  local: { staged: number; unstaged: number };
  /** The stash, newest first. Not read while no view is on screen: then absent, and the views keep the list they have. */
  stashes?: Stash[];
}

/** One stash entry, as `git stash list` gives it. */
export interface Stash {
  /** Its place in the list now: 0 for stash@{0}. It shifts as entries are pushed or dropped. */
  index: number;
  /** The stash commit: names the entry an action is for, whatever its place by then. */
  hash: string;
  /** git's description: "WIP on main: 1a2b3c4 Subject", or "On main: " and the message it was given. */
  message: string;
  /** When it was made, in seconds since the epoch. */
  time: number;
  /** The commit it was made on, then git's commit of what was staged, then (with untracked files) the commit of those. */
  parents: string[];
}

/**
 * What Stash Changes takes: every change, untracked files too ('all'); what is not staged,
 * untracked files too, leaving the staged changes in place ('keepStaged': git's --keep-index, whose
 * entry records the staged changes as well); or only what is staged ('staged': git's --staged).
 */
export type StashMode = 'all' | 'keepStaged' | 'staged';

/** What can be done with a stash entry: see its changes, apply it (and drop it: pop), drop it, or make a branch of it. */
export type StashAction = 'review' | 'apply' | 'pop' | 'drop' | 'branch';

export interface LogFilter {
  text?: string;
  regex?: boolean;
  matchCase?: boolean;
  branches?: string[];     // empty = all
  authors?: string[];
  since?: string;
  until?: string;
  paths?: string[];
  /** History of a line range in one file (git log -L). */
  lines?: { path: string; start: number; end: number };
  /** Follow one file across renames (git log --follow). */
  follow?: boolean;
}

export interface Worktree {
  path: string;
  head: string;
  branch: string; // '' when detached
  main: boolean;
  current: boolean;
  locked?: string; // the reason, or '' when locked without one
  prunable: boolean;
}

/** A GitHub Actions run, as the side bar shows it: the latest of its branch and workflow. */
export interface ActionRun {
  id: number;
  /** Which attempt of the run this is: 1, then one more for each re-run. */
  attempt: number;
  branch: string;
  workflow: string;
  /** running: queued or in progress; failed: failed or timed out; done: any other end. */
  state: 'running' | 'failed' | 'done';
  /** GitHub's own words: in_progress, queued, success, cancelled… */
  status: string;
  /** When it (this attempt of it) started, in seconds since the epoch. */
  started: number;
  /** When it last changed, in seconds since the epoch. */
  updated: number;
  /** Who started it (or this attempt of it). */
  actor?: string;
  /** The commit message or pull request title GitHub shows for it. */
  title?: string;
}

/** One GitHub repository Git Spirit watches, and its runs to list (maybe none). */
export interface ActionGroup {
  /** owner/repo, in lower case. */
  key: string;
  /** The workspace's repositories with it as their remote: several worktrees may share it. */
  roots: string[];
  runs: ActionRun[];
}

export type FileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

export interface FileChange {
  status: FileStatus;
  path: string;
  oldPath?: string;
}

/** What the commit form does: a new commit, the staged files added to the last one, or its message changed. */
export type CommitMode = 'commit' | 'amend' | 'reword';

// webview -> extension
export type ToHost =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'fetch' }
  /** Fetch every tag from the remotes, replacing local tags that point elsewhere. */
  | { type: 'fetchTags' }
  /** Fetch every repository Git Spirit found, not only the one shown. */
  | { type: 'fetchAll' }
  /**
   * Which repositories have a branch or tag whose name, or a commit on their current branch whose
   * message, holds `query` (any case); the webview matches repository names itself. An empty
   * `query` stops the search under way. `seq` ties the answer to this question.
   */
  | { type: 'searchRepos'; query: string; seq: number }
  /** Reload everything, as the Reload command does: the repositories, their logs and the GitHub Actions runs. */
  | { type: 'reloadAll' }
  | { type: 'loadMore' }
  | { type: 'setRepo'; root: string; openLog?: boolean }
  | { type: 'setFilter'; filter: LogFilter }
  /** Show the commits' changes in the review tab. `focus`: move the keyboard there too. */
  | { type: 'review'; hashes: string[]; focus?: boolean }
  /** Show the files not committed yet in the review tab. */
  | { type: 'reviewLocal'; focus?: boolean }
  /** How many files these commits changed, each against its first parent. */
  | { type: 'fileCounts'; hashes: string[] }
  /** `branch`: for rebaseOnto, the current branch the menu named. */
  | { type: 'commitAction'; action: string; hashes: string[]; branch?: string }
  /** `into`: for createPRInto, the current branch the menu named. */
  | { type: 'refAction'; action: string; ref: string; into?: string }
  | { type: 'toggleFavorite'; ref: string }
  | { type: 'pickPaths' }
  | { type: 'pickDate' }
  | { type: 'conflict'; action: 'open' | 'ours' | 'theirs' | 'resolved'; path: string }
  | { type: 'operation'; action: 'continue' | 'skip' | 'abort' }
  /**
   * Commit what is staged in this repository (the one the view shows), with this message. `amend`:
   * replace the last commit, `head`, with what is staged; `reword`: replace only its message.
   */
  | { type: 'commit'; root: string; message: string; mode?: CommitMode; head?: string }
  /** The last commit's whole message, for the form that amends it; `seq` ties the answer to the form that asked. */
  | { type: 'headMessage'; seq: number }
  /** `review: false` selects the revealed commit without opening it in the review tab. */
  | { type: 'openLog'; reveal?: string; filter?: LogFilter; review?: boolean }
  | { type: 'worktree'; action: 'open' | 'openHere' | 'remove' | 'lock' | 'unlock' | 'prune'; path: string }
  /**
   * Put changes not committed yet in the stash: see StashMode. `root`: the repository whose state
   * the view showed, which must still be the one it shows.
   */
  | { type: 'stashPush'; root: string; mode: StashMode }
  /**
   * Act on the stash entry whose commit is `hash`, listed for repository `root`. `index`: its
   * place as listed, which picks it among entries of the same commit (git stash store can make those).
   */
  | { type: 'stashAction'; action: StashAction; hash: string; index: number; root: string; focus?: boolean }
  /** Start an OpenCode chat in this repository. */
  | { type: 'openCodeChat'; root: string }
  /** Open this repository's page (by default, a log tab's own one) on its remote's website. */
  | { type: 'openRemote'; root?: string }
  /** Colour this repository's name in the repository list; null: no colour. */
  | { type: 'setRepoColor'; root: string; color: number | null }
  /** Select the folder of this repository (by default, the one the view shows) in the Explorer view. */
  | { type: 'revealRepo'; root?: string }
  /** Open a GitHub Actions run the side bar lists in the browser: its failed job's log when it failed. */
  | { type: 'openRun'; id: number }
  /** Take a GitHub Actions run off the side bar's list: the attempt of it the list shows. */
  | { type: 'hideRun'; id: number; attempt: number }
  /** The View menu changed what commit rows show: every log tab of the workspace follows. */
  | { type: 'setViewOptions'; view: LogViewOptions };

// extension -> webview
export type ToView =
  | { type: 'repos'; repos: RepoSummary[]; current: string }
  /** The answer to searchRepos `seq`: the roots of the repositories with such a branch, tag or commit. */
  | { type: 'repoMatches'; query: string; seq: number; roots: string[] }
  /**
   * The GitHub Actions runs to list in the side bar; no groups when the feature is off.
   * `underRepos`: under each repository of the Repositories section, when it is shown.
   */
  | { type: 'actions'; groups: ActionGroup[]; underRepos: boolean }
  /**
   * `openCode`: OpenCode is installed, so the repository menu offers a new chat there. `view`: what commit rows show.
   * `openRemoteFromIcon`: a click on the icon before a repository's name opens its page on the remote, not its log.
   */
  | { type: 'settings'; palette: Palette; openCode: boolean; view: LogViewOptions; openRemoteFromIcon: boolean }
  | { type: 'state'; state: RepoState }
  | { type: 'log'; rows: LogRow[]; append: boolean; hasMore: boolean; filtered: boolean }
  | { type: 'fileCounts'; counts: Record<string, number> }
  /** The uncommitted-files counts changed, and nothing else needed reloading. */
  | { type: 'local'; local: { staged: number; unstaged: number } }
  | { type: 'busy'; busy: boolean }
  /** The commit asked for is made (`ok`), or not: refused, failed or cancelled. */
  | { type: 'committed'; ok: boolean }
  /** The answer to headMessage `seq`: HEAD and its message; `hash` is empty when there is no last commit. */
  | { type: 'headMessage'; seq: number; hash: string; message: string }
  | { type: 'error'; message: string }
  /** `review: false`: select the commit only; the review tab stays as it is. */
  | { type: 'reveal'; hash: string; review?: boolean }
  | { type: 'setFilter'; filter: LogFilter }
  /** Another view of the same repository changed the filter: show it, don't send it back. */
  | { type: 'filterSync'; filter: LogFilter }
  /** `noRepo`: no repository to show at all, not one without commits. */
  | { type: 'empty'; message: string; noRepo?: boolean };
